"""Header fields against the named state: what was spent, and the empirical conditional entropy. entropy.py FIELDS.jsonl"""
import json,sys,math,collections
names="rowless from_rowless back kind skip flags_xor input_step answered_by cursor_row cursor_col modes scroll demand into_presentation member_index member_count predecessor rows closure grid".split()
ctx={'rowless':('from_rowless','back'),'kind':('rowless',),'input_step':('rowless','back'),'cursor_col':('rowless','cursor_row')}
tot=collections.Counter(); floor=collections.Counter(); spent=rows=n=0; per=[]
for l in open(sys.argv[1]):
    r=json.loads(l); F=[dict(zip(names,x[:20]))|{'back':min(x[2],6)} for x in r['fields']]; H=0
    for f in names:
        if f in('from_rowless','kind'): continue
        c=ctx.get(f,('rowless',)); J=collections.Counter(); C=collections.Counter()
        for x in F: k=tuple(x[g] for g in c if g!=f); J[(k,x[f])]+=1; C[k]+=1
        h=-sum(v*math.log2(v/C[k]) for (k,_),v in J.items()); floor[f]+=h; H+=h
    s=sum(x[20] for x in r['fields'])/1000; spent+=s; rows+=sum(x[21] for x in r['fields'])/1000; n+=len(F); per.append((r['name'],s/len(F),H/len(F),len(F)))
print(f"{n} compact frames: header {spent/n:.2f} bits spent, {sum(floor.values())/n:.2f} bits empirical conditional entropy; rows {rows/n:.2f} bits per frame")
print('floor by field (bits/frame):',{k:round(v/n,3) for k,v in floor.most_common()})
for p in sorted(per): print("  %-26s spent %.2f floor %.2f frames %d"%p)
