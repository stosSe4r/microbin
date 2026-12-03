#!/usr/bin/env python3
"""Origin download accounting and burn-after-read regression, independent of the CDN."""
import concurrent.futures
from http.cookies import SimpleCookie
import io
from pathlib import Path
import socket
import sqlite3
import tempfile
import zipfile

from share_flow import PNG, request, upload
from sqlite_persistence import running


def read_count(directory, slug):
    with sqlite3.connect(directory / 'store/database.sqlite') as db:
        row = db.execute('SELECT read_count FROM pasta WHERE slug=?', (slug,)).fetchone()
        return row[0] if row else None


def password_body(password):
    return (f'--burn-password\r\nContent-Disposition: form-data; name="password"\r\n\r\n{password}'
            '\r\n--burn-password--\r\n').encode()


def check():
    with tempfile.TemporaryDirectory(prefix='microbin-burn-') as scratch:
        directory = Path(scratch)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); port = sock.getsockname()[1]
        base = f'http://127.0.0.1:{port}'
        with running(directory, base, port, MICROBIN_THREADS='4'):
            # Following a cold short link consumes exactly one read at the file response.
            data = bytes(range(256)) * 16384
            slug = upload(base, files=[('book.epub', data)], extra=[('burn_after', '1')])
            status, headers, _ = request(f'{base}/{slug}')
            assert status == 302 and headers['Location'] == f'{base}/file/{slug}'
            assert headers['Cache-Control'] == 'no-store' and read_count(directory, slug) == 0
            assert request(headers['Location'], method='HEAD')[0] == 200
            assert request(headers['Location'], headers={'Range': 'bytes=999999999-'})[0] == 416
            assert request(headers['Location'] + '?fname=missing')[0] == 404
            assert read_count(directory, slug) == 0
            status, headers, body = request(f'{base}/file/{slug}')
            assert status == 200 and body == data and read_count(directory, slug) == 1
            assert 'no-store' not in headers.get('Cache-Control', '') and headers.get('ETag')
            assert request(f'{base}/{slug}')[0] == 404
            assert request(f'{base}/file/{slug}')[0] == 404
            assert not (directory / 'store/attachments' / slug).exists()

            # Range responses consume a read, conditional 304 and HEAD responses do not.
            slug = upload(base, files=[('photo.png', PNG)], extra=[('burn_after', '10')])
            assert request(f'{base}/{slug}')[1]['Location'].endswith('?preview=true')
            status, headers, body = request(f'{base}/file/{slug}?preview=true')
            assert status == 200 and body == PNG and headers['Content-Disposition'].startswith('inline')
            assert request(f'{base}/file/{slug}', headers={'If-None-Match': headers['ETag']})[0] == 304
            assert read_count(directory, slug) == 1
            status, _, body = request(f'{base}/file/{slug}', headers={'Range': 'bytes=0-1'})
            assert status == 206 and body == PNG[:2]
            assert read_count(directory, slug) == 2
            for _ in range(8):
                assert request(f'{base}/file/{slug}')[2] == PNG
            assert read_count(directory, slug) == 10
            assert request(f'{base}/file/{slug}')[0] == 404

            # The existing 15-second creator exemption also covers automatic image previews.
            boundary = 'burn-owner'
            body = (f'--{boundary}\r\nContent-Disposition: form-data; name="burn_after"\r\n\r\n1\r\n'
                    f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="owner.png"\r\n'
                    'Content-Type: image/png\r\n\r\n').encode() + PNG + f'\r\n--{boundary}--\r\n'.encode()
            status, headers, _ = request(base + '/upload', body, {'Content-Type': f'multipart/form-data; boundary={boundary}'})
            assert status == 302
            owner_slug = headers['Location'].rsplit('/', 1)[-1]
            cookie = SimpleCookie(headers['Set-Cookie'])['owner_token'].value
            owner = {'Cookie': 'owner_token=' + cookie}
            assert request(f'{base}/upload/{owner_slug}', headers=owner)[1]['Cache-Control'] == 'no-store'
            assert request(f'{base}/file/{owner_slug}', headers=owner)[2] == PNG
            assert read_count(directory, owner_slug) == 0
            other = upload(base, files=[('other.png', PNG)], extra=[('burn_after', '1')])
            assert request(f'{base}/file/{other}', headers=owner)[0] == 200
            assert read_count(directory, other) == 1, 'A creator cookie cannot exempt a different share'
            assert request(f'{base}/file/{owner_slug}')[2] == PNG
            assert request(f'{base}/file/{owner_slug}')[0] == 404

            # Eight simultaneous requests cannot all consume the same last read.
            slug = upload(base, files=[('concurrent.bin', data)], extra=[('burn_after', '1')])
            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
                responses = list(pool.map(lambda _: request(f'{base}/file/{slug}'), range(8)))
            assert sum(status == 200 for status, _, _ in responses) == 1
            assert all(status == 404 or body == data for status, _, body in responses)

            # Alternate download endpoints must not bypass the same read limit.
            slug = upload(base, files=[('one.bin', b'one'), ('two.bin', b'two')], extra=[('burn_after', '1')])
            status, _, body = request(f'{base}/archive/{slug}')
            assert status == 200
            with zipfile.ZipFile(io.BytesIO(body)) as archive:
                assert archive.read('one.bin') == b'one' and archive.read('two.bin') == b'two'
            assert request(f'{base}/archive/{slug}')[0] == 404
            slug = upload(base, files=[('private.bin', PNG)], privacy='private',
                          extra=[('burn_after', '1'), ('plain_key', 'download-password')])
            assert request(f'{base}/file/{slug}')[0] == 302 and read_count(directory, slug) == 0
            headers = {'Content-Type': 'multipart/form-data; boundary=burn-password'}
            assert request(f'{base}/secure_file/{slug}', password_body('wrong'), headers)[0] != 200
            assert read_count(directory, slug) == 0
            assert request(f'{base}/secure_file/{slug}', password_body('download-password'), headers)[2] == PNG
            assert request(f'{base}/secure_file/{slug}', password_body('download-password'), headers)[0] == 404

            # File read counts and the remaining allowance survive an abrupt restart.
            persistent = upload(base, files=[('persistent.bin', b'persistent')], extra=[('burn_after', '10')])
            for _ in range(9):
                assert request(f'{base}/file/{persistent}')[0] == 200
        with running(directory, base, port):
            assert read_count(directory, persistent) == 9
            assert request(f'{base}/file/{persistent}')[2] == b'persistent'
            assert request(f'{base}/file/{persistent}')[0] == 404
    print('PASS: short-link file burns, Range/HEAD/304, cache validators, creator previews, concurrent reads, ZIP/encrypted downloads and restart persistence')


if __name__ == '__main__':
    check()
