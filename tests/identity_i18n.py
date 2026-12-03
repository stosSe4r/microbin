#!/usr/bin/env python3
"""Browser language and identity regression; requires Playwright via NODE_PATH."""
import json,os,socket,sqlite3,subprocess,tempfile
from pathlib import Path
from sqlite_persistence import running
from share_flow import request,upload,PNG
with tempfile.TemporaryDirectory() as scratch:
 directory=Path(scratch)
 with socket.socket() as sock:
  sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
 base=f'http://127.0.0.1:{port}'
 with running(directory,base,port):
  env=dict(os.environ,TEST_BASE=base)
  result=json.loads(subprocess.check_output(['node',str(Path(__file__).with_suffix('.cjs'))],env=env,text=True))
  with sqlite3.connect(directory/'store/database.sqlite') as c:
   assert c.execute('SELECT uploader FROM pasta WHERE slug=?',(result['slug'],)).fetchone()==(result['id'],)
  with sqlite3.connect(directory/'store/audit.sqlite') as c:
   assert c.execute("SELECT visitor_id FROM operation_log WHERE operation='create' AND share_slug=?",(result['slug'],)).fetchone()==(result['id'],)
  slug=upload(base,files=[('test.png',PNG)])
  status,headers,body=request(base+'/file/'+slug)
  assert status==200 and body==PNG and 'Set-Cookie' not in headers and 'no-store' not in headers.get('Cache-Control','')
 with running(directory,base,port):
  with sqlite3.connect(directory/'store/database.sqlite') as c:
   assert c.execute('SELECT uploader FROM pasta WHERE slug=?',(result['slug'],)).fetchone()==(result['id'],)
print('PASS: language selection, browser identity, attribution, content isolation and file caching')
