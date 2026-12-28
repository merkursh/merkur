"""plan.py TRACE OUT: the application's own messages of a census trace, for both ends."""
import json,sys
ports={}
out={"edge":[],"page":[],"end":0}
for line in open(sys.argv[1]):
    p=line.split(); t=float(p[0]); a,b=p[2].split('-')
    if p[1] not in("edge>browser","browser>edge"): continue
    conn=int(a if b=='4433' else b)-49151
    for f in p[4:]:
        kind,_,n=f.partition(':')
        if kind not in("DATAGRAM","STREAM"): continue
        n=int(n)
        # type, length and quarter stream id of a datagram; type, id, offset, length of a stream
        n-= (3 if n<66 else 4) if kind=="DATAGRAM" else 6
        out["edge" if p[1]=="edge>browser" else "page"].append([t,conn,kind[0],max(n,1)])
    out["end"]=max(out["end"],t)
json.dump(out,open(sys.argv[2],"w"))
