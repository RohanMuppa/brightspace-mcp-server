import json,sys
for l in open(sys.argv[1]):
    d=json.loads(l); tot=sum(d["n"].values())
    print(f"## {d['file']} wall {d['wall']:.0f} ms, inside tests {d['tests']:.0f}, cpu {d['cpu']:.0f} (user {d['user']:.0f} sys {d['sys']:.0f}), {tot} calls, sum {sum(d['ms'].values()):.0f} ms")
    for k,v in sorted(d["ms"].items(),key=lambda x:-x[1])[:12]: print(f"     {k:24} n={d['n'][k]:5} sum={v:7.0f} mean={v/d['n'][k]:6.2f} max={d['max'][k]:6.0f}")
    print("     timers",dict(sorted(d["timers"].items(),key=lambda x:-x[1])[:8])); print("     slow",d["slow"][:8])
