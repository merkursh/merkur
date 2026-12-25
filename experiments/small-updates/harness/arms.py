"""Total display+control bytes per arm: arms.py LOSS RTT files..."""
import json,sys,collections
loss,rtt=int(sys.argv[1]),float(sys.argv[2]); R=collections.defaultdict(lambda: collections.defaultdict(list))
for f in sys.argv[3:]:
    for l in open(f):
        r=json.loads(l)
        if r['loss']==loss and r['rtt']==rtt: R[r['name']][r['arms']].append(r)
T=lambda r:r['data']+r['fec']+r['replica']+r['ctrl']+r['commit']
arms=sorted({a for v in R.values() for a in v})
print(f"{'':27}"+''.join(f"{a:>9}" for a in arms)+"   bad(div,rej,refused,unshown) maxp99  ack_up")
for n,v in sorted(R.items()):
    m={a:sum(map(T,v[a]))/len(v[a]) for a in v}; bad={a:[sum(r[k] for r in v[a]) for k in('diverged','rejected','small_refused','unshown','false_resyncs')] for a in v}
    print(f"{n:27}"+''.join(f"{m.get(a,0):>9.0f}" for a in arms)+"   "+str({a:b for a,b in bad.items() if any(b)})+" "+'/'.join(f"{max(r['p99'] for r in v[a]):.0f}" for a in arms if a in v)+"  "+'/'.join(f"{sum(r['ack_up'] for r in v[a])/len(v[a]):.0f}" for a in arms if a in v))
