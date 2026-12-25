"""What packet lengths say about typed characters, and what padding costs: leak.py RECORDINGS SEALS.tsv LABEL"""
import sys,struct,math,collections
rec,seals,label=sys.argv[1:4]; S=collections.defaultdict(list)
for l in open(seals):
    n,at,form,prefix,head,content,rows,seq=l.split('\t'); S[n].append((float(at),int(form),int(prefix),int(head)+int(content),int(rows),int(seq)))
def keys(n):
    d=open(f"{rec}/{n}.keys",'rb').read(); a=6; out=[]
    while a<len(d): t,k=struct.unpack('<QI',d[a:a+12]); out.append((t/1000,d[a+12:a+12+k])); a+=12+k
    return out
def mi(pairs):
    n=len(pairs); a=collections.Counter(x for x,_ in pairs); b=collections.Counter(y for _,y in pairs); j=collections.Counter(pairs)
    return sum(v/n*math.log2(v*n/(a[x]*b[y])) for (x,y),v in j.items())
for n in sorted(S):
    if '120x40' not in n or not any(w in n for w in('bash_typing','fast_typist','nvim_insert','password')): continue
    ks=keys(n); ends=[t for t,_ in ks[1:]]+[1e18]; P=[]; echoed=collections.Counter()
    for i,(t,k) in enumerate(ks):
        rows=[s for s in S[n] if t-0.05<=s[0]<min(ends[i]-0.05,t+40) and s[4]>0]; echoed[bool(rows)]+=1
        if rows and len(k)==1 and 32<=k[0]<127: P.append((chr(k[0]).lower(),rows[0][3]))
    if not P: print(f"{label} {n}: no echo follows a key in {echoed[False]} of {len(ks)} keys"); continue
    import random; r=random.Random(1); base=sum(mi(list(zip([x for x,_ in P],r.sample([y for _,y in P],len(P))))) for _ in range(20))/20
    L=collections.Counter(y for _,y in P); f=[s for s in S[n]]; tot=sum(s[2]+s[3]+16 for s in f)
    pad=lambda k: sum(-s[3]%k for s in f if s[1]!=3)
    def left(k): q=[(x,-(-y//k)*k) for x,y in P]; b=sum(mi(list(zip([x for x,_ in q],r.sample([y for _,y in q],len(q))))) for _ in range(20))/20; return max(0,mi(q)-b)
    print(f"{label} {n}: left after padding to 4 / 8 / 16: {left(4):.2f} / {left(8):.2f} / {left(16):.2f} bits")
    print(f"{label} {n}: echo payload lengths {dict(sorted(L.items()))}; length tells {max(0,mi(P)-base):.2f} bits of a character (shuffled baseline {base:.2f} removed); padding payloads to 4 / 8 / 16 bytes costs {pad(4)} / {pad(8)} / {pad(16)} of {tot}")
