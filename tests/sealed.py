#!/usr/bin/env python3
"""Encrypted upload/browser-key/Passkey regression, with an isolated SQLite server."""
import json,os,socket,sqlite3,subprocess,tempfile
from pathlib import Path
from sqlite_persistence import running
from share_flow import request
with tempfile.TemporaryDirectory() as scratch:
 directory=Path(scratch)
 with socket.socket() as sock:
  sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
 # WebAuthn requires a domain rather than an IP literal.
 base=f'http://localhost:{port}'
 with running(directory,base,port,MICROBIN_ENCRYPTION_CLIENT_SIDE='false',MICROBIN_ENCRYPTION_SERVER_SIDE='false'):
  env=dict(os.environ,TEST_BASE=base,TEST_DIRECTORY=str(directory))
  result=json.loads(subprocess.check_output(['node',str(Path(__file__).with_suffix('.cjs'))],env=env,text=True))
  with sqlite3.connect(directory/'store/database.sqlite') as c:
   row=c.execute('SELECT content,file_name,pasta_type,encrypt_server,encrypt_client,encrypted_key FROM pasta WHERE slug=?',(result['slug'],)).fetchone()
   assert row[:5]==('','encrypted.bin','sealed-v1',0,1),row[:5]
   assert 'private note' not in row[5] and result['password'] not in row[5]
   assert c.execute('SELECT count(*) FROM pasta WHERE slug=?',(result['deleted'],)).fetchone()==(0,)
  blob=(directory/'store/attachments'/result['slug']/'encrypted.bin').read_bytes()
  assert b'private note' not in blob and b'private-name' not in blob
  with sqlite3.connect(directory/'store/audit.sqlite') as c:
   assert c.execute("SELECT count(*) FROM operation_log WHERE operation='delete' AND share_slug=? AND status=302",(result['deleted'],)).fetchone()==(1,)
  before=row
 with running(directory,base,port):
  assert request(base+'/p/'+result['slug'])[0]==200
  with sqlite3.connect(directory/'store/database.sqlite') as c:
   assert c.execute('SELECT content,file_name,pasta_type,encrypt_server,encrypt_client,encrypted_key FROM pasta WHERE slug=?',(result['slug'],)).fetchone()==before
print('PASS: encrypted uploads/chunks, password/keys/PRF, tamper rejection, burn/delete and restart')
