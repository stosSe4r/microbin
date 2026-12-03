extern crate core;

use crate::args::ARGS;
use crate::endpoints::{
    admin, archive, auth_admin, auth_upload, create, edit, errors, file, guide, list,
    pasta as pasta_endpoint, qr, remove, static_resources,
};
use crate::pasta::Pasta;
use crate::util::db::read_all;
use crate::util::telemetry::start_telemetry_thread;
use actix_web::middleware::Condition;
use actix_web::{guard, middleware, web, App, HttpServer};
use actix_web_httpauth::middleware::HttpAuthentication;
use chrono::Local;
use env_logger::Builder;
use log::LevelFilter;
use std::fs;
use std::io::Write;
use std::sync::Mutex;

pub mod args;
pub mod pasta;

pub mod util {
    #[cfg(feature = "default")]
    pub mod audit;
    pub mod animalnumbers;
    pub mod auth;
    pub mod db;
    pub mod db_json;
    #[cfg(feature = "default")]
    pub mod db_sqlite;
    #[cfg(feature = "default")]
    pub mod sqlite;
    pub mod hashids;
    pub mod shortlinks;
    pub mod sealed;
    pub mod misc;
    pub mod syntaxhighlighter;
    pub mod telemetry;
    pub mod version;
    pub mod http_client;
}

pub mod endpoints {
    pub mod admin;
    pub mod archive;
    pub mod auth_admin;
    pub mod auth_upload;
    pub mod create;
    pub mod chunks;
    pub mod edit;
    pub mod errors;
    pub mod file;
    pub mod guide;
    pub mod list;
    pub mod pasta;
    pub mod qr;
    pub mod remove;
    pub mod static_resources;
}

pub struct AppState {
    pub pastas: Mutex<Vec<Pasta>>,
}

#[actix_web::main]
async fn main() -> std::io::Result<()> {
    Builder::new()
        .format(|buf, record| {
            writeln!(
                buf,
                "{} [{}] - {}",
                Local::now().format("%Y-%m-%dT%H:%M:%S"),
                record.level(),
                record.args()
            )
        })
        .filter(None, LevelFilter::Info)
        .init();

    log::info!(
        "MicroBin starting on http://{}:{}",
        ARGS.bind.to_string(),
        ARGS.port.to_string()
    );

    match fs::create_dir_all(format!("{}/public", ARGS.data_dir)) {
        Ok(dir) => dir,
        Err(error) => {
            log::error!(
                "Couldn't create data directory {}/attachments/: {:?}",
                ARGS.data_dir,
                error
            );
            panic!(
                "Couldn't create data directory {}/attachments/: {:?}",
                ARGS.data_dir, error
            );
        }
    };

    util::shortlinks::FormatInput { format: String::new(), custom: String::new() }
        .pattern().expect("Invalid MICROBIN_SHORT_LINK_FORMAT");
    let mut pastas = read_all();
    let mut changed = false;
    for pasta in &mut pastas {
        if pasta.slug.is_none() {
            pasta.slug = Some(pasta.id_as_animals());
            changed = true;
        }
    }
    if changed { util::db::update_all(&pastas); }
    let data = web::Data::new(AppState { pastas: Mutex::new(pastas) });

    #[cfg(feature = "default")]
    let audit = {
        let log = util::audit::AuditLog::open(&std::path::Path::new(&ARGS.data_dir).join("audit.sqlite"))
            .map_err(std::io::Error::other)?;
        let log = web::Data::new(log);
        util::audit::AuditLog::start_cleanup(log.clone());
        log
    };

    let chunks = web::Data::new(endpoints::chunks::ChunkUploads::new()?);
    let cleanup = chunks.clone();
    actix_web::rt::spawn(async move {
        loop {
            actix_web::rt::time::sleep(std::time::Duration::from_secs(600)).await;
            let data = cleanup.clone();
            let _ = web::block(move || data.cleanup()).await;
        }
    });

    if !ARGS.disable_telemetry {
        start_telemetry_thread();
    }

    HttpServer::new(move || {
        let app = App::new();
        #[cfg(feature = "default")]
        let app = app.app_data(audit.clone()).route("/visitor", web::get().to(util::audit::visitor_info));
        let app = app
            .app_data(data.clone())
            .app_data(chunks.clone())
            .wrap(middleware::NormalizePath::trim())
            .wrap(
                middleware::Logger::new(r#"%{r}a "%r" %s %b "%{Referer}i" "%{User-Agent}i" %T"#)
            // `%{r}a` is actix's built‑in "real ip" token, which uses
            // ConnectionInfo::realip_remote_addr(). it picks up headers like
            // X-Real-IP / X-Forwarded-For when the framework is behind a proxy.
            )
            // Conditional / Public Services
            .service(pasta_endpoint::getpasta)
            .service(pasta_endpoint::postpasta)
            .service(pasta_endpoint::getshortpasta)
            .service(pasta_endpoint::postshortpasta)
            .service(pasta_endpoint::getrawpasta)
            .service(pasta_endpoint::postrawpasta)
            .service(pasta_endpoint::redirecturl)
            .service(pasta_endpoint::shortredirecturl)
            .service(qr::getqr)
            .service(file::get_file)
            .service(archive::get_archive)
            .service(file::post_secure_file)
            .service(static_resources::static_resources)
            .service(guide::guide)
            .service(auth_upload::auth_file_with_status)
            .service(auth_upload::auth_upload_with_status)
            .service(auth_upload::auth_raw_pasta_with_status)
            .service(auth_upload::auth_edit_private_with_status)
            .service(auth_upload::auth_remove_private_with_status)
            .service(auth_upload::auth_file)
            .service(auth_upload::auth_upload)
            .service(auth_upload::auth_raw_pasta)
            .service(auth_upload::auth_edit_private)
            .service(auth_upload::auth_remove_private)
            // Reserve the single-segment protected endpoints before matching a slug.
            .service(
                web::resource("/{id}")
                    .guard(guard::fn_guard(|ctx| {
                        !matches!(
                            ctx.head().uri.path().trim_matches('/'),
                            "list" | "admin" | "auth_admin" | "upload" | "incorrect"
                        )
                    }))
                    .route(web::get().to(pasta_endpoint::shortlink))
            )
            // Protected Services (Require Login)
            .service(
                web::scope("")
                    .wrap(Condition::new(
                        ARGS.auth_basic_username.is_some()
                            && ARGS.auth_basic_username.as_ref().unwrap().trim() != "",
                        HttpAuthentication::basic(util::auth::auth_validator),
                    ))
                    .service(web::scope("/upload/chunks")
                        .app_data(web::PayloadConfig::new(endpoints::chunks::CHUNK_SIZE))
                        .route("/start", web::post().to(endpoints::chunks::start))
                        .route("/{id}", web::delete().to(endpoints::chunks::cancel))
                        .route("/{id}/{offset}", web::put().to(endpoints::chunks::append)))
                    .service(web::resource("/upload/options/availability").route(web::post().to(util::shortlinks::availability)))
                    .service(web::resource("/list/remove").route(web::post().to(remove::batch_remove)))
                    .service(create::index)
                    .service(auth_admin::auth_admin)
                    .service(auth_admin::auth_admin)
                    .service(auth_admin::auth_admin_with_status)
                    .service(edit::get_edit)
                    .service(edit::get_edit_with_status)
                    .service(edit::post_edit)
                    .service(edit::post_edit_private)
                    .service(edit::post_submit_edit_private)
                    .service(admin::get_admin)
                    .service(admin::post_admin)
                    .service(remove::remove)
                    .service(remove::post_remove)
                    .service(list::list)
                    .service(web::resource("/upload").route(web::post().to(create::create)))
                    .service(create::index_with_status)
            )
            .default_service(web::route().to(errors::not_found));
        #[cfg(feature = "default")]
        let app = app.wrap(middleware::from_fn(util::audit::record));
        app
    })
    .bind_auto_h2c((ARGS.bind, ARGS.port))?
    .workers(ARGS.threads as usize)
    .run()
    .await
}
