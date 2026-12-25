"""Fill REPORT.md's tables from results/: tables.py RESULTS_DIR > tables.md"""
import json,sys,glob,collections,statistics as st
D=sys.argv[1]; M=collections.defaultdict(list); mosh=collections.defaultdict(list)
for f in glob.glob(D+'/merkur_*.jsonl'):
    for r in map(json.loads,open(f)): M[(r['name'],r['rtt'],r['loss'],r['arms'])].append(r)
for f in glob.glob(D+'/mosh_*.jsonl'):
    for r in map(json.loads,open(f)):
        if r['proxy_late']<.02 and (r['late']<.02 or r['late']<.1 and('idle' in r['name'] or 'gradient_200' in r['name'])): mosh[(r['name'],r['loss'])].append(r)
A=lambda v,f:sum(map(f,v))/len(v); T=lambda r:r['data']+r['fec']+r['replica']+r['ctrl']+r['commit']; N=lambda r:r['data_n']+r['fec_n']+r['replica_n']; I=lambda r:T(r)+r['input_ack']
names=sorted({k[0] for k in M}); light=[n for n in names if n.startswith('light')]; short=lambda n:n.replace('light_','').replace('_',' ').replace('heavy ','heavy: ').replace('heavy_','heavy: ')
import struct,os
def seconds(n):
    t=0
    for ext,at in(('.mzpty',10),('.keys',6)):
        d=open(os.path.join(os.path.dirname(os.path.abspath(__file__)),'..','recordings',n+ext),'rb').read()
        while at<len(d): x,k=struct.unpack('<QI',d[at:at+12]); t=max(t,x); at+=12+k
    return t/1e6
# Heartbeats, from source constants and not replayed: a browser ping every 2 s is
# answered by a pong datagram (1+5+20+16) and its reliable twin (4+5+20+16); the
# daemon's own ping (1+5+12+16) is due every 5 s and leaves on its 2 s tick.
beat=lambda n:seconds(n)/2*(42+45)+seconds(n)/6*34
def everything():
    print("| light recording | today | final | final without the redundant ACK datagram | Mosh | today/Mosh | final/Mosh | without/Mosh |\n|---|--:|--:|--:|--:|--:|--:|--:|"); c=[[],[],[]]
    for n in light:
        t,f,m=M[(n,74,0,0)],M[(n,74,0,13)],mosh[(n,0)]; mb=A(m,lambda r:r['down']); h=beat(n)
        w=[A(t,I)+h,A(f,I)+h,A(f,lambda r:I(r)-30*r['ack_said'])+h]
        for q,x in zip(c,w): q.append(x/mb)
        print(f"| {short(n)} | "+' | '.join(f"{x:,.0f}" for x in w)+f" | {mb:,.0f} | "+' | '.join(('**%.2f**' if x>=mb else '%.2f')%(x/mb) for x in w)+" |")
    print("\nSmaller than Mosh: "+', '.join(f"{l} {sum(x<1 for x in q)} of {len(q)} (median {st.median(q):.2f})" for l,q in zip(('today','final','final without the redundant ACK datagram'),c))+"\n")
def variants():
    for a,l in((5,'1+3, check rides'),(21,'1+3, check in its own record'),(13,'final, check rides'),(29,'final, check in its own record'),(9,'1 + row walk, digest as today')):
        v=[r for f in glob.glob(D+f'/*_arm{a}.jsonl') if 'corrupt' not in f for r in map(json.loads,open(f)) if r['name'].startswith('light') and r['loss']==0 and r['rtt']==74]; print(f"{l}: {sum(map(T,v)):,}")
def versus(loss):
    print(f"| recording | today | final | Mosh | final/Mosh | today + input ACKs | final + input ACKs | Mosh | final/Mosh |\n|---|--:|--:|--:|--:|--:|--:|--:|--:|"); a=[];b=[]
    for n in names:
        t,f,m=M[(n,74,loss,0)],M[(n,74,loss,13)],mosh[(n,loss)]
        if not(t and f and m): continue
        mb=A(m,lambda r:r['down']); x,y=A(f,T)/mb,A(f,I)/mb
        if n in light: a.append(x); b.append(y)
        print(f"| {short(n)} | {A(t,T):,.0f} | {A(f,T):,.0f} | {mb:,.0f} | {x:.2f} | {A(t,I):,.0f} | {A(f,I):,.0f} | {mb:,.0f} | {'**'+format(y,'.2f')+'**' if y>=1 else format(y,'.2f')} |")
    print(f"\nLight recordings: display and control smaller than Mosh in {sum(x<1 for x in a)} of {len(a)}, median {st.median(a):.2f}; with input ACKs {sum(x<1 for x in b)} of {len(b)}, median {st.median(b):.2f}.\n")
def ip(loss):
    print("| recording | packets today / final / Mosh | Mosh IP bytes | final/Mosh at +38 | at +48 | at +58 |\n|---|--:|--:|--:|--:|--:|"); c=collections.defaultdict(list)
    for n in light:
        t,f,m=M[(n,74,loss,0)],M[(n,74,loss,13)],mosh[(n,loss)]
        if not(t and f and m): continue
        mi=A(m,lambda r:r['down']+28*r['down_n']); q=[A(f,lambda r:I(r)+o*N(r))/mi for o in(38,48,58)]
        for o,x in zip((38,48,58),q): c[o].append(x)
        print(f"| {short(n)} | {A(t,N):.0f} / {A(f,N):.0f} / {A(m,lambda r:r['down_n']):.0f} | {mi:,.0f} | "+' | '.join(f"{x:.2f}" for x in q)+" |")
    print("\nMedian "+', '.join(f"+{o}: {st.median(v):.2f} ({sum(x<1 for x in v)} of {len(v)} smaller)" for o,v in c.items())+"\n")
def split():
    print("| recording | arm | datagrams | header | prefix+counter | tag | content | FEC | control | input ACKs | upstream ACKs |\n|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|")
    for n in names:
        for a,l in((0,'today'),(13,'final')):
            v=M[(n,74,0,a)]; g=lambda k:A(v,lambda r:r[k]); print(f"| {short(n)} | {l} | {g('data_n'):,.0f} | {g('header'):,.0f} | {g('prefix'):,.0f} | {g('tag'):,.0f} | {g('content'):,.0f} | {g('fec'):,.0f} | {g('ctrl')+g('commit'):,.0f} | {g('input_ack'):,.0f} | {g('ack_up'):,.0f} |")
def ideas():
    arms=[(0,'today'),(1,'1'),(4,'3'),(5,'1+3'),(7,'1+2+3'),(13,'final'),(15,'final + 2')]
    print("| recording | "+' | '.join(l for _,l in arms)+" |\n|---|"+'--:|'*len(arms)); s=collections.Counter()
    for n in names:
        w=[A(M[(n,74,0,a)],T) if M[(n,74,0,a)] else 0 for a,_ in arms]
        if n in light:
            for (a,_),x in zip(arms,w): s[a]+=x
        print(f"| {short(n)} | "+' | '.join(f"{x:,.0f}" for x in w)+" |")
    print("| **all light** | "+' | '.join(f"**{s[a]:,.0f}**" for a,_ in arms)+" |\n")
def loss():
    print("| loss | arm | bytes, all light | p50 | p95 | p99 | max | seed sd of p99 | diverged / refused / undelivered |\n|--:|---|--:|--:|--:|--:|--:|--:|--:|")
    for rtt,l in((10,0),(74,0),(74,1),(74,3),(74,5)):
        for a,x in((0,'today'),(1,'1'),(5,'1+3'),(7,'1+2+3'),(13,'final')):
            v=[r for n in light for r in M[(n,rtt,l,a)]]; by=collections.defaultdict(list)
            for r in v: by[r['seed']].append(r['p99'])
            q=[st.mean(b) for b in by.values()]
            print(f"| {l}%{' (10 ms RTT)' if rtt==10 else ''} | {x} | {sum(map(T,v))/len(by):,.0f} | {st.median(r['p50'] for r in v):.1f} | {st.mean(r['p95'] for r in v):.1f} | {st.mean(r['p99'] for r in v):.1f} | {max(r['max'] for r in v):.0f} | {st.stdev(q) if len(q)>1 else 0:.1f} | {sum(r['diverged'] for r in v)} / {sum(r['rejected']+r['unresolved']+r['small_refused'] for r in v)} / {sum(r['unshown'] for r in v)} |")
def cpu():
    for a,l in((0,'today'),(13,'final')):
        for k in('light','heavy'):
            v=[r for n in names if n.startswith(k) for r in M[(n,74,0,a)]]; print(f"{l} {k}: seal {st.median(r['seal_ns'] for r in v)} ns, {st.mean(r['seal_allocs'] for r in v):.2f} allocations; expand {st.median(r['decode_ns'] for r in v)} ns; ack said {sum(r['ack_said'] for r in v)} of {sum(r['input_ack_n']//2 for r in v)}")
    up=lambda a:sum(A(M[(n,74,0,a)],lambda r:r['ack_up']+r['resync_up']) for n in light); print('upstream light',up(0),up(13)); print('runs',sum(map(len,M.values())),'mosh kept',sum(map(len,mosh.values())),'cells under 3',[(k,len(v)) for k,v in mosh.items() if len(v)<3])
for t,f in(("everything",everything),("variants",variants),("versus 0%",lambda:versus(0)),("versus 3%",lambda:versus(3)),("ip 0%",lambda:ip(0)),("ip 3%",lambda:ip(3)),("ideas",ideas),("loss",loss),("split",split),("cpu",cpu)): print(f"\n<!-- {t} -->"); f()
