import json,sys,collections
rows=[json.loads(l) for f in sys.argv[1:] for l in open(f)]
rows.sort(key=lambda r:(r['name'],r['arms'],r['rtt'],r['loss'],r['seed']))
print(f"{'recording':27}{'arm':>4}{'rtt':>4}{'ls':>3} {'total':>7}{'data':>7}{'n':>5}{'hdr':>6}{'pfx':>6}{'tag':>6}{'cont':>6}{'fec':>6}{'repl':>6}{'ctrl':>6}{'cn':>4}{'cmt':>6}{'inack':>6}{'ackup':>7} {'p50':>6}{'p95':>6}{'p99':>6}{'max':>6} dv rj un forms")
for r in rows:
    tot=r['data']+r['fec']+r['replica']+r['ctrl']+r['commit']
    print(f"{r['name']:27}{r['arms']:>4}{r['rtt']:>4.0f}{r['loss']:>3} {tot:>7}{r['data']:>7}{r['data_n']:>5}{r['header']:>6}{r['prefix']:>6}{r['tag']:>6}{r['content']:>6}{r['fec']:>6}{r['replica']:>6}{r['ctrl']:>6}{r['ctrl_n']:>4}{r['commit']:>6}{r['input_ack']:>6}{r['ack_up']:>7} {r['p50']:>6.1f}{r['p95']:>6.1f}{r['p99']:>6.1f}{r['max']:>6.0f} {r['diverged']:>2} {r['rejected']:>2} {r['unresolved']:>2} {r['forms']} {r['unshown']}")
