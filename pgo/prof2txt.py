# prof2txt.py raw.profraw out.proftext: raw v11 wasm32 profile (56-byte records) written by a v10 runtime -> LLVM text profile
import struct,sys,zlib,hashlib
d=open(sys.argv[1],'rb').read(); h=struct.unpack('<16Q',d[:128]); nc,ns=h[5],h[9]; pad=(8-ns%8)%8
n0=len(d)-ns-pad; c0=n0-8*nc; N=(c0-128)//56; print('records',N,'counters',nc)
C=struct.unpack(f'<{nc}Q',d[c0:n0]); names=[]; p=n0; end=n0+ns
def uleb():
    global p; r=s=0
    while 1:
        b=d[p]; p+=1; r|=(b&127)<<s; s+=7
        if b<128: return r
while p<end:
    if d[p]==0: p+=1; continue
    u,z=uleb(),uleb(); b=zlib.decompress(d[p:p+z]) if z else d[p:p+u]; assert len(b)==u; p+=z or u; names+=b.split(b'\1')
M={struct.unpack('<Q',hashlib.md5(n).digest()[:8])[0]:n.decode() for n in names}; print('names',len(M))
out=[':ir']; miss=0; seen=set(); r0=None; used=0
for i in range(N):
    f=struct.unpack('<QQ10I',d[128+56*i:128+56*(i+1)]); rel,k=f[2],f[7]
    if r0 is None: r0=rel
    o=((rel-r0+56*i)&0xffffffff); assert o%8==0 and o//8+k<=nc,(i,o,k); used+=k
    if f[0] not in M: miss+=1; continue
    c=C[o//8:o//8+k]; key=(f[0],f[1])
    if key in seen: continue
    seen.add(key); out+=[M[f[0]],str(f[1]),str(k),*map(str,c),'']
print('missing names',miss,'counters used',used); open(sys.argv[2],'w').write('\n'.join(out)+'\n')
