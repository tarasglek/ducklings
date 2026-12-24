# coldlist.py app.proftext HOT out.csv : every profiled function whose peak count is below HOT gets minsize+optsize before any inlining
import sys
m={}
for b in open(sys.argv[1]).read().split('\n\n'):
    x=[y for y in b.split('\n') if y and y!=':ir']
    if len(x)>3: n=x[0].split(';')[-1]; m[n]=max(m.get(n,0),max(map(int,x[3:])))
H=int(sys.argv[2]); c=[n for n,v in m.items() if v<H and ',' not in n]
open(sys.argv[3],'w').write(''.join(f'{n},minsize\n{n},optsize\n' for n in c)); print(len(m),'functions, cold+warm',len(c),'hot',len(m)-len(c))
