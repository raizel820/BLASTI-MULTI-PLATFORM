#!/usr/bin/env python3
"""postprocess-audit-report.py — WPS-compat footer/pgNumType patches per toc.md."""
import re, shutil, sys, zipfile, os

SRC = "/home/z/my-project/download/BLASTI-Engine-Audit-v0.7.10.docx"
TMP = SRC + ".tmp"

with zipfile.ZipFile(SRC, "r") as zin:
    names = zin.namelist()
    data = {n: zin.read(n) for n in names}

# 1. Remove empty <w:pgNumType/> (cover section artifact)
doc = data["word/document.xml"].decode("utf-8")
doc = doc.replace("<w:pgNumType/>", "")

# 1b. Merge the TOC field-begin paragraph with the first entry paragraph.
#     add_toc_placeholders.py leaves the field begin+instr+separate inside a
#     TOC1-styled paragraph that also holds a duplicate first entry with an
#     empty PAGEREF (renders as a page-less duplicate TOC line). Move the
#     field runs into the next entry paragraph and drop the carrier paragraph.
m = re.search(
    r'<w:p[^>]*>(?:(?!</w:p>).)*?<w:instrText[^>]*>\s*TOC (?:(?!</w:p>).)*?</w:p>',
    doc, re.S,
)
if m:
    p1 = m.group(0)
    runs = re.findall(r'<w:r>(?:(?!</w:r>).)*?fldChar(?:(?!</w:r>).)*?</w:r>|<w:r>(?:(?!</w:r>).)*?instrText(?:(?!</w:r>).)*?</w:r>', p1, re.S)
    rest = re.search(r'<w:p[^>]*>(?:(?!</w:p>).)*?</w:p>', doc[m.end():], re.S)
    if runs and rest:
        p2 = rest.group(0)
        p2_new = p2
        insert_at = p2_new.find("</w:pPr>")
        if insert_at == -1:
            insert_at = p2_new.find(">") + 1
        else:
            insert_at += len("</w:pPr>")
        p2_new = p2_new[:insert_at] + "".join(runs) + p2_new[insert_at:]
        doc = doc[:m.start()] + p2_new + doc[m.end() + len(p2):]
        print("merged TOC field-begin into first entry paragraph (removed duplicate)")
data["word/document.xml"] = doc.encode("utf-8")

# 2. Patch footer PAGE instrText with explicit format switches.
#    Footer files are shared per section by docx-js: footer for the Roman
#    section and footer for the body section are distinct files. Identify by
#    order of appearance in document.xml sectPr references.
footers = sorted([n for n in names if re.match(r"word/footer\d+\.xml", n)])
# Map footer -> section by scanning document.xml for footerReference r:id order
rels = data["word/_rels/document.xml.rels"].decode("utf-8")
rid_to_target = dict(re.findall(r'Id="([^"]+)"[^>]*Target="(footer\d+\.xml)"', rels))
refs = re.findall(r'<w:footerReference[^>]*r:id="([^"]+)"', doc)
ordered_targets = [rid_to_target.get(r) for r in refs if rid_to_target.get(r)]
# First referenced footer = front matter (Roman), second = body (Arabic)
patch_plan = {}
if len(ordered_targets) >= 1:
    patch_plan["word/" + ordered_targets[0]] = "ROMAN"
for t in ordered_targets[1:]:
    patch_plan["word/" + t] = "arabic"
for fname, fmt in patch_plan.items():
    if fname not in data:
        continue
    xml = data[fname].decode("utf-8")
    xml = re.sub(
        r"(<w:instrText[^>]*>)\s*PAGE\s*(</w:instrText>)",
        lambda m: m.group(1) + f" PAGE \\* {fmt} \\* MERGEFORMAT " + m.group(2),
        xml,
    )
    data[fname] = xml.encode("utf-8")
    print(f"patched {fname} -> {fmt}")

with zipfile.ZipFile(TMP, "w", zipfile.ZIP_DEFLATED) as zout:
    for n in names:
        zout.writestr(n, data[n])
shutil.move(TMP, SRC)
print("postprocess done:", SRC)
