"""Parse Autorocket prisma schema -> LLM-friendly JSON. Usage: python schema_to_json.py schema.prisma out_dir"""
import json, re, sys, collections
src = open(sys.argv[1], encoding="utf-8").read().replace("\r\n", "\n")
out = sys.argv[2]
SC = {"String":"text","Int":"integer","BigInt":"bigint","Float":"double precision","Decimal":"numeric",
      "Boolean":"boolean","DateTime":"timestamp","Json":"jsonb","Bytes":"bytea"}
enums, models = {}, {}
group, pending = None, []
lines = src.split("\n"); i = 0
while i < len(lines):
    l = lines[i].rstrip(); s = l.strip()
    m = re.match(r"//\s*[─\-=]{2,}\s*(.+?)\s*[─\-=]*\s*$", s)
    if m and not s.startswith("///"): group = m.group(1).strip(" ─-=")
    if s.startswith("//"): pending.append(s.lstrip("/ ").strip())
    elif s == "": pending = pending[-3:] if False else pending
    me = re.match(r"enum\s+(\w+)\s*\{", s)
    mm = re.match(r"model\s+(\w+)\s*\{", s)
    if me or mm:
        name = (me or mm).group(1); body = []; i += 1
        while lines[i].strip() != "}": body.append(lines[i]); i += 1
        if me:
            enums[name] = {"values":[b.strip().split()[0] for b in body if b.strip() and not b.strip().startswith("//")]}
        else:
            models[name] = {"group":group,"doc":" ".join(pending[-3:]) if pending else "","body":body}
        pending = []
    elif s and not s.startswith("//"): pending = []
    i += 1
names = set(models)
tables = {}
for mname, md in models.items():
    cols, rels, pk, uniques, indexes, tmap = [], [], [], [], [], mname
    fcomment = []
    for b in md["body"]:
        s = b.strip()
        if not s: fcomment = []; continue
        if s.startswith("//"): fcomment.append(s.lstrip("/ ").strip()); continue
        if s.startswith("@@"):
            if s.startswith("@@map"): tmap = re.search(r'"(.+?)"', s).group(1)
            elif s.startswith("@@id"): pk = re.findall(r"\w+", re.search(r"\[(.*?)\]", s).group(1))
            elif s.startswith("@@unique"): uniques.append(re.findall(r"\w+", re.search(r"\[(.*?)\]", s).group(1)))
            elif s.startswith("@@index"): indexes.append(re.findall(r"\w+", re.search(r"\[(.*?)\]", s).group(1)))
            continue
        cm = ""
        if "//" in s: s, cm = s.split("//", 1); s = s.strip(); cm = cm.strip()
        fm = re.match(r"(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$", s)
        if not fm: continue
        fname, ftype, arr, opt, attrs = fm.groups()
        doc = " ".join(fcomment + ([cm] if cm else [])); fcomment = []
        if ftype in names:
            r = re.search(r"@relation\((.*)\)", attrs)
            ent = {"field":fname,"to_model":ftype,"many":bool(arr)}
            if r:
                f = re.search(r"fields:\s*\[(.*?)\]", r.group(1)); rf = re.search(r"references:\s*\[(.*?)\]", r.group(1))
                if f and rf:
                    ent["fk_columns"] = re.findall(r"\w+", f.group(1)); ent["ref_columns"] = re.findall(r"\w+", rf.group(1))
                    od = re.search(r"onDelete:\s*(\w+)", r.group(1))
                    if od: ent["on_delete"] = od.group(1)
            rels.append(ent); continue
        c = {"name":fname}
        c["type"] = ("enum:"+ftype) if ftype in enums else SC.get(ftype, ftype)
        if arr: c["type"] += "[]"
        c["nullable"] = bool(opt)
        if "@id" in attrs: c["pk"] = True; pk = pk or [fname]
        if "@unique" in attrs: c["unique"] = True
        d = re.search(r"@default\((.*?)\)(?:\s|$)", attrs)
        if d: c["default"] = d.group(1)
        mp = re.search(r'@map\("(.+?)"\)', attrs)
        c["db_name"] = mp.group(1) if mp else fname
        db = re.search(r"@db\.(\w+)", attrs)
        if db: c["db_type"] = db.group(1)
        if "@updatedAt" in attrs: c["auto_updated"] = True
        if doc: c["note"] = doc
        cols.append(c)
    colnames = {c["name"] for c in cols}
    fk = {}
    for r in rels:
        for a, bcol in zip(r.get("fk_columns", []), r.get("ref_columns", [])): fk[a] = (r["to_model"], bcol)
    for c in cols:
        if c["name"] in fk: c["fk"] = {"model":fk[c["name"]][0],"column":fk[c["name"]][1]}
    t = {"table":tmap,"group":md["group"],"primary_key":pk,"columns":cols}
    if md["doc"]: t["note"] = md["doc"]
    t["tenant_scoped"] = "tenantId" in colnames
    soft = [x for x in ("deletedAt","isDeleted","isActive") if x in colnames]
    if soft: t["soft_delete_columns"] = soft
    if uniques: t["unique"] = uniques
    if indexes: t["indexes"] = indexes
    t["relations"] = rels
    tables[mname] = t
# model -> db table name for FK targets
for t in tables.values():
    for c in t["columns"]:
        if "fk" in c: c["fk"]["table"] = tables[c["fk"]["model"]]["table"]
    for r in t["relations"]: r["to_table"] = tables[r["to_model"]]["table"]
groups = collections.defaultdict(list)
for k, t in tables.items(): groups[t["group"] or "ungrouped"].append(t["table"])
meta = {"source":"backend_botivate_os/prisma/schema.prisma (origin/main)","database":"PostgreSQL",
 "table_count":len(tables),"enum_count":len(enums),
 "sql_rules":["Table and column names are case-sensitive camelCase: ALWAYS double-quote them, e.g. SELECT \"tenantId\" FROM \"User\".",
  "Table name = 'table' field (Prisma model name unless @@map); column name = 'db_name'.",
  "Every table with tenant_scoped=true MUST be filtered by \"tenantId\" = $1 (multi-tenant isolation).",
  "Where soft_delete_columns exists, filter deletedAt IS NULL (and isActive=true when relevant).",
  "Enum columns hold the string values listed in 'enums'.",
  "DateTime columns are timestamp (UTC); Json columns are jsonb; Decimal columns are numeric.",
  "Use fk / relations to JOIN: child.fk_column = parent.ref_column."]}
full = {"meta":meta,"enums":enums,"tables":{t["table"]:t for t in tables.values()}}
json.dump(full, open(out+"/autorocket_schema.json","w",encoding="utf-8"), ensure_ascii=False, indent=1)
# compact: one line per table for prompt use
cl = []
for t in tables.values():
    parts = []
    for c in t["columns"]:
        p = c["db_name"]+" "+c["type"].replace("enum:","")+("?" if c["nullable"] else "")
        if c.get("pk"): p += " PK"
        if "fk" in c: p += " ->"+c["fk"]["table"]+"."+c["fk"]["column"]
        parts.append(p)
    cl.append(f'{t["table"]}'+(" [tenant]" if t["tenant_scoped"] else "")+": "+", ".join(parts))
open(out+"/autorocket_schema_compact.txt","w",encoding="utf-8").write("\n".join(sorted(cl))+"\n")
# index: group -> tables
json.dump({"groups":groups},open(out+"/autorocket_schema_groups.json","w",encoding="utf-8"),ensure_ascii=False,indent=1)
print(len(tables),"tables",len(enums),"enums;",sum(len(t["columns"]) for t in tables.values()),"columns;",
      sum(1 for t in tables.values() if t["tenant_scoped"]),"tenant-scoped;",len(groups),"groups")
