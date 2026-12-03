use std::fs::File;
use std::path::PathBuf;

use crate::args::ARGS;
use crate::util::auth;
use crate::util::misc::remove_expired;
use crate::util::misc::decrypt_file;
use crate::AppState;
use crate::Pasta;
use crate::util::shortlinks::resolve_id;
use actix_multipart::Multipart;
use actix_web::http::header;
use actix_web::{post, route, web, Error, HttpRequest, HttpResponse};

use std::collections::HashMap;

/// Count the content response, not the short-link redirect or a failed/HEAD request.
/// The caller holds the share lock through the check and persisted increment, so
/// concurrent downloads cannot all claim the last remaining read.
pub(super) fn record_download(
    request: &HttpRequest,
    pastas: &mut Vec<Pasta>,
    index: usize,
    response: &HttpResponse,
) {
    if !matches!(request.method().as_str(), "GET" | "POST")
        || !matches!(response.status().as_u16(), 200 | 206)
    {
        return;
    }
    if request.cookie("owner_token").is_some_and(|cookie| {
        super::pasta::verify_owner_token(cookie.value(), &pastas[index].id_as_animals(), pastas)
    }) {
        return;
    }

    pastas[index].read_count += 1;
    pastas[index].last_read = chrono::Utc::now().timestamp();
    crate::util::db::update(Some(pastas), Some(&pastas[index]));
}

#[post("/secure_file/{id}")]
pub async fn post_secure_file(
    request: HttpRequest,
    data: web::Data<AppState>,
    id: web::Path<String>,
    payload: Multipart,
    query: web::Query<HashMap<String, String>>,
) -> Result<HttpResponse, Error> {
    // get access to the pasta collection
    let mut pastas = data.pastas.lock().unwrap();

    let id = resolve_id(&id, &pastas);

    // remove expired pastas (including this one if needed)
    remove_expired(&mut pastas);

    // find the index of the pasta in the collection based on u64 id
    let mut index: usize = 0;
    let mut found: bool = false;
    for (i, pasta) in pastas.iter().enumerate() {
        if pasta.id == id {
            index = i;
            found = true;
            break;
        }
    }

    let password = auth::password_from_multipart(payload).await?;

    if found {
        let mut target_filename = None;
        if let Some(fname) = query.get("fname") {
             // sanitize fname? It should match one of the attachments or file.
             // Security check: ensure fname is in the list of files for this pasta
             if let Some(file) = &pastas[index].file {
                 if file.name() == *fname {
                     target_filename = Some(file.name());
                 }
             }
             if target_filename.is_none() {
                 if let Some(attachments) = &pastas[index].attachments {
                     for att in attachments {
                         if att.name() == *fname {
                             target_filename = Some(att.name());
                             break;
                         }
                     }
                 }
             }
        }

        // Fallback to primary file if no fname or not found (and fname wasn't provided)
        if target_filename.is_none() && query.get("fname").is_none() {
             if let Some(file) = &pastas[index].file {
                 target_filename = Some(file.name());
             }
        }

        if let Some(filename) = target_filename {
            // Try new naming scheme {filename}.enc first, then fallback to data.enc (legacy/primary)
            let mut enc_path = format!(
                "{}/attachments/{}/{}.enc",
                ARGS.data_dir,
                pastas[index].id_as_animals(),
                filename
            );
            
            if !std::path::Path::new(&enc_path).exists() {
                 // Fallback for legacy primary file
                 enc_path = format!(
                    "{}/attachments/{}/data.enc",
                    ARGS.data_dir,
                    pastas[index].id_as_animals()
                );
            }

            if let Ok(file) = File::open(&enc_path) {
                // Not compatible with NamedFile from actix_files (it needs a File
                // to work therefore secure files do not support streaming
                let decrypted_data: Vec<u8> = decrypt_file(&password, &file)?;

                // Set the content type based on the file extension
                let content_type = mime_guess::from_path(&filename)
                    .first_or_octet_stream()
                    .to_string();

                // Create a response with the decrypted data
                let response = HttpResponse::Ok()
                    .content_type(content_type)
                    .append_header((
                        "Content-Disposition",
                        format!("attachment; filename=\"{}\"", filename),
                    ))
                    // TODO: make streaming <21-10-24, dvdsk>
                    .body(decrypted_data);
                record_download(&request, &mut pastas, index, &response);
                return Ok(response);
            }
        }
    }
    Ok(HttpResponse::NotFound().finish())
}

#[route("/file/{id}", method = "GET", method = "HEAD")]
pub async fn get_file(
    request: actix_web::HttpRequest,
    id: web::Path<String>,
    data: web::Data<AppState>,
    query: web::Query<HashMap<String, String>>,
) -> Result<HttpResponse, Error> {
    // get access to the pasta collection
    let mut pastas = data.pastas.lock().unwrap();

    let id_intern = resolve_id(&id, &pastas);

    // remove expired pastas (including this one if needed)
    remove_expired(&mut pastas);

    // find the index of the pasta in the collection based on u64 id
    let mut index: usize = 0;
    let mut found: bool = false;
    for (i, pasta) in pastas.iter().enumerate() {
        if pasta.id == id_intern {
            index = i;
            found = true;
            break;
        }
    }

    if found {
        // Determine which file to serve
        let mut target_file = None;
        if let Some(fname) = query.get("fname") {
            if let Some(file) = &pastas[index].file {
                if file.name() == *fname {
                    target_file = Some(file);
                }
            }
            if target_file.is_none() {
                if let Some(attachments) = &pastas[index].attachments {
                    for att in attachments {
                        if att.name() == *fname {
                            target_file = Some(att);
                            break;
                        }
                    }
                }
            }
        } else {
            // Default to primary file
             if let Some(file) = &pastas[index].file {
                target_file = Some(file);
            }
        }

        if let Some(pasta_file) = target_file {
            if pastas[index].encrypt_server {
                return Ok(HttpResponse::Found()
                    .append_header((
                        "Location",
                        format!("{}/auth_file/{}", ARGS.public_path_as_str(), pastas[index].id_as_animals()),
                    ))
                    .finish());
            }

            // Construct the path to the file
            let file_path = format!(
                "{}/attachments/{}/{}",
                ARGS.data_dir,
                pastas[index].id_as_animals(),
                pasta_file.name()
            );
            let file_path = PathBuf::from(file_path);

            // This will stream the file and set the content type based on the
            // file path
            let file_reponse = actix_files::NamedFile::open(file_path)?;
            
            let disposition = if query.get("preview").map(|s| s == "true").unwrap_or(false) {
                header::DispositionType::Inline
            } else {
                header::DispositionType::Attachment
            };

            let file_reponse = file_reponse.set_content_disposition(header::ContentDisposition {
                disposition,
                parameters: vec![header::DispositionParam::Filename(
                    pasta_file.name().to_string(),
                )],
            });
            // This takes care of streaming/seeking using the Range
            // header in the request.
            let mut response = file_reponse.into_response(&request);
            // Uploaded documents share the site's origin, but must not run scripts
            // or access its IndexedDB key store when opened as previews.
            response.headers_mut().insert(header::CONTENT_SECURITY_POLICY, header::HeaderValue::from_static("sandbox"));
            response.headers_mut().insert(header::X_CONTENT_TYPE_OPTIONS, header::HeaderValue::from_static("nosniff"));
            record_download(&request, &mut pastas, index, &response);
            return Ok(response);
        }
    }

    Ok(HttpResponse::NotFound().finish())
}
