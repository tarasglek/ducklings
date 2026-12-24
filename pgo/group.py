# group.py in.wasm(with names) app.proftext HOT out.wasm|- : share of code bytes per tier; writes the module with functions ordered hot, warm, never-run
import sys,subprocess,os
B=os.path.join(os.path.dirname(os.path.abspath(__file__)),'../build/emsdk/upstream/bin/')
src,prof,HOT,dst=sys.argv[1],sys.argv[2],int(sys.argv[3]),sys.argv[4]; d=open(src,'rb').read()
def ul(p):
    r=s=0
    while 1:
        b=d[p]; p+=1; r|=(b&127)<<s; s+=7
        if b<128: return r,p
def enc(n):
    o=bytearray()
    while 1:
        b=n&127; n>>=7; o.append(b|(128 if n else 0))
        if not n: return bytes(o)
p=8; secs=[]
while p<len(d):
    i=d[p]; n,q=ul(p+1); secs.append((i,p,q,q+n)); p=q+n
nimp=0; sizes=[]; names={}; ns=None; ssz={}
for i,a,q,e in secs:
    ssz[i]=ssz.get(i,0)+e-a
    if i==2:
        n,p=ul(q)
        for _ in range(n):
            for _ in range(2): l,p=ul(p); p+=l
            k=d[p]; p+=1
            if k==0: _,p=ul(p); nimp+=1
            elif k==1: p+=1; f,p=ul(p); _,p=ul(p); _,p=(ul(p) if f&1 else (0,p))
            elif k==2: f,p=ul(p); _,p=ul(p); _,p=(ul(p) if f&1 else (0,p))
            elif k==3: p+=2
            else: p+=1; _,p=ul(p)
    if i==10:
        n,p=ul(q)
        for _ in range(n): z,r=ul(p); sizes.append(r+z-p); p=r+z
    if i==0:
        l,p=ul(q)
        if d[p:p+l]==b'name':
            ns=(a,e); p+=l
            while p<e:
                k=d[p]; z,p=ul(p+1); end=p+z
                if k==1:
                    n,p=ul(p)
                    for _ in range(n): x,p=ul(p); l,p=ul(p); names[x]=d[p:p+l].decode('utf8','replace'); p+=l
                p=end
cnt={}
for b in open(prof).read().split('\n\n'):
    x=[y for y in b.split('\n') if y and y!=':ir']
    if len(x)>3: n=x[0].split(';')[-1]; cnt[n]=max(cnt.get(n,0),max(map(int,x[3:])))
raw=list(cnt); dem=subprocess.run([B+'llvm-cxxfilt'],input='\n'.join(raw),capture_output=True,text=True).stdout.split('\n'); D={}
for r,m in zip(raw,dem): D[m]=max(D.get(m,0),cnt[r]); D[r]=max(D.get(r,0),cnt[r])
T={'hot':[0,0],'warm':[0,0],'split-off cold':[0,0],'never run':[0,0],'no profile':[0,0]}; order={}; new={}
R={'hot':0,'warm':1,'split-off cold':2,'no profile':2,'never run':3}; ex=[]
for j,z in enumerate(sizes):
    n=names.get(nimp+j,''); b=n.split(' (.')[0].split(' [clone')[0]
    if '.cold' in n: t='split-off cold'
    else:
        c=D.get(n,D.get(b)); t='no profile' if c is None else 'hot' if c>=HOT else 'warm' if c else 'never run'
        if c is None: ex.append((z,n))
    T[t][0]+=1; T[t][1]+=z; new[nimp+j]=f'{R[t]}{j:07d}'
tot=sum(sizes); print(f'{os.path.basename(src)}: {len(sizes)} functions, code {tot/1e6:.2f} MB, data {ssz.get(11,0)/1e6:.2f} MB, names {(ns[1]-ns[0])/1e6 if ns else 0:.2f} MB, module without names {(len(d)-(ns[1]-ns[0] if ns else 0))/1e6:.2f} MB')
for k,(n,z) in T.items(): print(f'  {k:15} {n:6} functions {z/1e6:7.2f} MB {100*z/tot:5.1f}% of code')
if '-v' in sys.argv: print(sorted(ex,reverse=True)[:12])
if dst!='-':
    body=bytes([1]); m=enc(len(new))+b''.join(enc(i)+enc(len(s))+s.encode() for i,s in new.items()); body+=enc(len(m))+m; c=enc(4)+b'name'+body
    open(dst+'.tmp','wb').write(d[:ns[0]]+b'\0'+enc(len(c))+c+d[ns[1]:])
    subprocess.run([B+'wasm-opt','--all-features','--reorder-functions-by-name','--strip-debug','--strip-producers','-o',dst,dst+'.tmp'],check=True); os.remove(dst+'.tmp'); print('  grouped, stripped:',os.path.getsize(dst))
