"""Write packages/merkur-codec/src/small_prior.rs from MERKUR_SMALL_TRAIN output (training recordings only)."""
import json,sys,math
rows=[json.loads(l) for l in open(sys.argv[1])]; n=len(rows[0]['ctx']); ONE=32768
lg=lambda p: math.log(p/(ONE-p)); out=[]
for i in range(n):
    # Contexts a recording never coded in hold the starting 1/2 and say nothing.
    seen=[r['ctx'][i] for r in rows if r['ctx'][i]!=ONE//2]
    x=sum(map(lg,seen))/len(seen) if seen else 0.0
    out.append(round(ONE/(1+math.exp(-x))))
# Distance: exp-Golomb bit probabilities by count, one recording one vote.
num=[0.0]*8; den=[0.0]*8
for r in rows:
    d=r['distances']
    for v in d:
        k=(v).bit_length()-1; w=1/len(d)
        for i in range(k+1):
            c=min(i,5); den[c]+=w; num[c]+=w*(i<k)
        if k: c=6 if k==1 else 7; den[c]+=w; num[c]+=w*(v>>(k-1)&1)
dist=[round(ONE*min(0.98,max(0.02,(a+.05)/(b+.1)))) for a,b in zip(num,den)]
fmt=lambda v:'\n'.join('    '+' '.join(f'{x},' for x in v[i:i+16]) for i in range(0,len(v),16))
open(sys.argv[2],'w').write('//! EXPERIMENT: initial contexts of the compact form, from the training\n//! recordings (`experiments/small-updates/harness/train_prior.py`).\npub(crate) const PRIOR: &[u16] = &[\n'+fmt(out)+'\n];\npub(crate) const DISTANCE: &[u16] = &[\n'+fmt(dist)+'\n];\n')
print(n,'contexts; distance',dist)
