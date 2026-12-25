"""Paired repair times of identical injections: heal.py today.jsonl other.jsonl RTT"""
import json,sys,collections
def load(f): return {(r['name'],r['rtt'],r['loss'],r['seed']):r for r in map(json.loads,open(f))}
a,b,rtt=load(sys.argv[1]),load(sys.argv[2]),float(sys.argv[3]); G=collections.defaultdict(list)
for k in a:
    x,y=dict(map(tuple,a[k]['heals'])),dict(map(tuple,b[k]['heals'])); inj=set(range(1,a[k]['corrupted']+1))
    for i in inj: G[k[2]].append((x.get(i),y.get(i),k,i))
for l,v in sorted(G.items()):
    both=[(p,q,k,i) for p,q,k,i in v if p is not None and q is not None]; late=[(q-p,k[0],k[3]%97,i,p,q) for p,q,k,i in both if q>p+rtt+1]
    print(f"loss {l}%: injected {len(v)}; today repaired {sum(p is not None for p,*_ in v)}, new {sum(q is not None for _,q,*_ in v)}; today repaired and new did not: {sum(p is not None and q is None for p,q,*_ in v)}; both {len(both)}: median today {sorted(p for p,*_ in both)[len(both)//2]} new {sorted(q for _,q,*_ in both)[len(both)//2]} ms, max {max(p for p,*_ in both)} / {max(q for _,q,*_ in both)}; p95 {sorted(p for p,*_ in both)[len(both)*95//100]} / {sorted(q for _,q,*_ in both)[len(both)*95//100]}; later than today + 1 RTT: {len(late)}", sorted(late,reverse=True)[:3])
print('false alarms', sum(r['false_resyncs'] for r in a.values()), sum(r['false_resyncs'] for r in b.values()))
