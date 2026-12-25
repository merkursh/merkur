import struct,sys
d=open(sys.argv[1],'rb').read(); a=10; o=b''
while a<len(d):
    t,n=struct.unpack('<QI',d[a:a+12]); o+=d[a+12:a+12+n]; a+=12+n
sys.stdout.buffer.write(o)
