"""versus.py MOSH_DIR_PREFIX arm-files... : Merkur arms against Mosh, per recording."""
import json,sys,glob,collections,statistics as st
mosh=collections.defaultdict(list)
for f in glob.glob(sys.argv[1]+'*.jsonl'):
    for l in open(f):
        r=json.loads(l)
        # The idle recording's only late write is its empty end mark; the largest
        # gradient never ran on time in stock mosh-server, and its runs are kept.
        if r['proxy_late']<.02 and (r['late']<.02 or r['late']<.1 and ('idle' in r['name'] or 'gradient_200' in r['name'])): mosh[(r['name'],r['loss'])].append(r)
M=collections.defaultdict(list)
for f in sys.argv[2:]:
    for l in open(f):
        r=json.loads(l)
        if r['rtt']==74: M[(r['name'],r['loss'],r['arms'])].append(r)
D=lambda r:r['data']+r['fec']+r['replica']+r['ctrl']+r['commit']
N=lambda r:r['data_n']+r['fec_n']+r['replica_n']
A=lambda v,f:sum(map(f,v))/len(v)
final=max(k[2] for k in M if k[2] in(13,))
for loss in (0,3):
    print(f"\n### {loss}% loss\n\n| recording | today | final | Mosh | final / Mosh | + input ACKs: today | final | final / Mosh | datagrams today / final / Mosh | IP est. today | final | Mosh | final / Mosh at +38, +48, +58 |\n|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|")
    ra=[];rb=[]
    for n in sorted({k[0] for k in M}):
        t,f,m=M[(n,loss,0)],M[(n,loss,final)],mosh[(n,loss)]
        if not m or not f: continue
        mb,mn=A(m,lambda r:r['down']),A(m,lambda r:r['down_n']); td,fd=A(t,D),A(f,D); ti,fi=(A(v,lambda r:D(r)+r['input_ack']) for v in(t,f)); tn,fn=A(t,N),A(f,N)
        # Control records and input ACKs share the packet of the frame of the same turn.
        ip=lambda b,n,o:b+n*o; mi=mb+28*mn
        if n.startswith('light'): ra.append(fd/mb); rb.append(fi/mb)
        print(f"| {n} | {td:,.0f} | {fd:,.0f} | {mb:,.0f} | **{fd/mb:.2f}** | {ti:,.0f} | {fi:,.0f} | **{fi/mb:.2f}** | {tn:.0f} / {fn:.0f} / {mn:.0f} | {ip(ti,tn,48):,.0f} | {ip(fi,fn,48):,.0f} | {mi:,.0f} | {ip(fi,fn,38)/mi:.2f}, {ip(fi,fn,48)/mi:.2f}, {ip(fi,fn,58)/mi:.2f} |")
    print(f"\nLight median final / Mosh: {st.median(ra):.2f} display and control only, {st.median(rb):.2f} with input ACKs; Mosh runs per cell: {sorted({len(v) for v in mosh.values()})}")
