#!/usr/bin/env python3
import json,hashlib,urllib.request,sys
base=sys.argv[1].rstrip('/') if len(sys.argv)>1 else 'https://alazab.com/brand'
def fetch(url):
    with urllib.request.urlopen(url,timeout=25) as r:
        assert r.status==200,(url,r.status)
        return r.read(),r.headers.get_content_type()
for path,ctype in [('/','text/html'),('/llms.txt','text/plain')]:
    b,t=fetch(base+path); assert t==ctype,(path,t); print('PASS',path)
b,t=fetch(base+'/manifest.json'); assert t=='application/json',t
m=json.loads(b)
for a in m['assets']:
    b,t=fetch(base+'/'+a['id']+'.png'); assert t=='image/png' and hashlib.sha256(b).hexdigest()==a['sha256'],a['id']; print('PASS',a['id'])
print('All public HTTP checks passed without credentials')
