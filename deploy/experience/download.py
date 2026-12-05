import concurrent.futures, urllib.request, os, sys, time
url=sys.stdin.readline().strip()
if not url.startswith('https://'):raise SystemExit('HTTPS download URL required')
root=os.path.dirname(os.path.abspath(__file__))
start=time.time()
with urllib.request.urlopen(urllib.request.Request(url,method='HEAD'),timeout=30) as r:
    total=int(r.headers['Content-Length'])
print('Release archive bytes:',total,flush=True)
workers=32
chunk=(total+workers-1)//workers
parts=os.path.join(root,'.download-parts')
os.makedirs(parts,exist_ok=True)
# Validate the assembled archive against the release SHA256 before Docker runs.
def get(i):
    lo=i*chunk;hi=min(total-1,lo+chunk-1)
    if lo>=total:return
    p=os.path.join(parts,str(i))
    if os.path.exists(p) and os.path.getsize(p)==hi-lo+1:return
    for attempt in range(4):
        try:
            req=urllib.request.Request(url,headers={'Range':f'bytes={lo}-{hi}'})
            with urllib.request.urlopen(req,timeout=90) as r:
                if r.status!=206:raise RuntimeError('Range response required')
                with open(p+'.tmp','wb') as f:
                    while True:
                        data=r.read(262144)
                        if not data:break
                        f.write(data)
            if os.path.getsize(p+'.tmp')!=hi-lo+1:raise RuntimeError('Incomplete range')
            os.replace(p+'.tmp',p)
            print('Completed part',i+1,'/',workers,flush=True)
            return
        except Exception:
            if attempt==3:raise RuntimeError('Part download failed: '+str(i)) from None
            time.sleep(2)
with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:list(pool.map(get,range(workers)))
with open(os.path.join(root,'parallel-release.zip'),'wb') as target:
    for i in range(workers):
        p=os.path.join(parts,str(i))
        if os.path.exists(p):
            with open(p,'rb') as source:
                while True:
                    data=source.read(1048576)
                    if not data:break
                    target.write(data)
for i in range(workers):
    p=os.path.join(parts,str(i))
    if os.path.exists(p):os.unlink(p)
os.rmdir(parts)
print('Downloaded seconds:',round(time.time()-start),flush=True)

