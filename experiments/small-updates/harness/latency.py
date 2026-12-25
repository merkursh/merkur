"""Pooled latency per arm and loss, with the spread of each seed as the noise: latency.py files..."""
import json,sys,collections,statistics as st
R=collections.defaultdict(list)
for f in sys.argv[1:]:
    for l in open(f):
        r=json.loads(l)
        if r['name'].startswith('light'): R[(r['rtt'],r['loss'],r['arms'])].append(r)
print('| RTT | loss | arm | p50 | p95 | p99 | max | mean of p99 (sd over seeds) | mean of max (sd over seeds) | bad |\n|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|')
for k,v in sorted(R.items()):
    by=collections.defaultdict(list)
    for r in v: by[r['seed']].append(r)
    m=lambda f:[sum(r[f] for r in x)/len(x) for x in by.values()]
    sd=lambda x: st.stdev(x) if len(x)>1 else 0
    print(f"| {k[0]:.0f} | {k[1]} | {k[2]} | {st.median(r['p50'] for r in v):.1f} | {st.mean(r['p95'] for r in v):.1f} | {st.mean(r['p99'] for r in v):.1f} | {max(r['max'] for r in v):.0f} | {st.mean(m('p99')):.1f} ({sd(m('p99')):.1f}) | {st.mean(m('max')):.1f} ({sd(m('max')):.1f}) | {sum(r['diverged']+r['rejected']+r['unresolved']+r['small_refused']+r['unshown'] for r in v)} |")
