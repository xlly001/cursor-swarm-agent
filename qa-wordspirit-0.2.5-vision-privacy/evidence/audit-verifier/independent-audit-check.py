#!/usr/bin/env python3
"""Independent QA recomputation of WordSpirit global/session audit hash chains."""
import hashlib
import json
import re
import stat
import sys
from collections import Counter
from pathlib import Path

GENESIS = "genesis"
SESSION_GENESIS = "session-genesis"
CJK = re.compile(r"[\u3400-\u9fff]")
BEARER = re.compile(r"(?i)bearer\s+[a-z0-9._-]{8,}")
FORBIDDEN_KEYS = {
    "text", "rawtext", "confirmedtext", "reason", "windowtitle", "title",
    "content", "prompt", "instruction", "transcript", "value", "password",
    "secret", "apikey", "authorization", "modeloutput", "modelreason", "modeltarget",
}
ALLOWED_TARGETS = {"[REDACTED_TARGET]"}
ALLOWED_CJK_NOTES = {
    "tileBytes 仅含 dirty-region JPEG；本地证据图与 LLM 最近帧重传另计",
}


def stable(value):
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, list):
        return "[" + ",".join(stable(item) if item is not None else "null" for item in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value)
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + stable(value[k]) for k in keys) + "}"
    raise TypeError(type(value).__name__)


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def walk(value, path="$"):
    if isinstance(value, dict):
        for key, child in value.items():
            yield path + "." + key, key, child
            yield from walk(child, path + "." + key)
    elif isinstance(value, list):
        for index, child in enumerate(value):
            yield f"{path}[{index}]", str(index), child


def check_content(events, secrets, allowed_editor):
    hits = []
    forbidden_fields = []
    args = []
    strings = 0
    cjk_strings = []
    for event_index, event in enumerate(events):
        for path, key, value in walk(event):
            if isinstance(value, str):
                strings += 1
                if CJK.search(value) and value not in ALLOWED_CJK_NOTES:
                    cjk_strings.append({"path": path, "event": event.get("seq")})
                if BEARER.search(value) or value.startswith("data:image/"):
                    hits.append({"path": path, "kind": "bearer-or-image"})
                for label, secret in secrets.items():
                    if secret and secret in value:
                        hits.append({"path": path, "kind": label})
            normalized = key.lower().replace("_", "")
            if normalized in FORBIDDEN_KEYS:
                # Null means the field was deliberately retained as a bounded
                # schema slot, not that model free text was persisted.
                if value is None:
                    continue
                if normalized == "target" and value in ALLOWED_TARGETS:
                    continue
                # instructionSha256 and similar hashes normalize differently and
                # therefore never enter this exact-name set.
                forbidden_fields.append({"path": path, "event": event.get("seq"), "key": key})
            if key == "args" and isinstance(value, list):
                args.extend({"path": path, "event": event.get("seq"), "value": item}
                            for item in value if isinstance(item, str))
    bad_args = [item for item in args if item["value"] != allowed_editor]
    return {
        "stringsScanned": strings,
        "secretHits": hits,
        "forbiddenFields": forbidden_fields,
        "cjkStrings": cjk_strings,
        "argsCount": len(args),
        "badArgs": bad_args,
        "pass": not hits and not forbidden_fields and not cjk_strings and not bad_args,
    }


def verify_file(path, secrets, allowed_editor):
    path = Path(path)
    raw = path.read_bytes()
    events = [json.loads(line) for line in raw.decode("utf-8").splitlines() if line.strip()]
    errors = []
    prev = GENESIS
    expected_seq = 1
    sessions = {}
    for event in events:
        seq = event.get("seq")
        if seq != expected_seq:
            errors.append({"kind": "seq", "at": seq, "expected": expected_seq})
        if event.get("prevHash") != prev:
            errors.append({"kind": "prevHash", "at": seq})
        material = f"{prev}|{seq}|{event.get('ts')}|{event.get('type')}|{stable(event.get('data'))}"
        expected_hash = sha(material)
        if event.get("hash") != expected_hash:
            errors.append({"kind": "hash", "at": seq})
        sid = event.get("sessionId")
        if sid:
            state = sessions.setdefault(sid, {"seq": 0, "prev": SESSION_GENESIS, "events": 0})
            state["seq"] += 1
            smaterial = f"{state['prev']}|{state['seq']}|{seq}|{event.get('ts')}|{event.get('type')}|{sid}|{stable(event.get('data'))}"
            expected_session_hash = sha(smaterial)
            if event.get("sessionSeq") != state["seq"]:
                errors.append({"kind": "sessionSeq", "at": seq, "sid": sid})
            if event.get("sessionPrevHash") != state["prev"]:
                errors.append({"kind": "sessionPrevHash", "at": seq, "sid": sid})
            if event.get("sessionHash") != expected_session_hash:
                errors.append({"kind": "sessionHash", "at": seq, "sid": sid})
            state["prev"] = expected_session_hash
            state["events"] += 1
        prev = event.get("hash")
        expected_seq = seq + 1

    anchor_path = Path(str(path) + ".head")
    anchor = json.loads(anchor_path.read_text()) if anchor_path.exists() else None
    if anchor:
        if not events or anchor.get("seq") != events[-1].get("seq") or anchor.get("hash") != events[-1].get("hash"):
            errors.append({"kind": "headAnchor"})
    file_mode = stat.S_IMODE(path.stat().st_mode)
    anchor_mode = stat.S_IMODE(anchor_path.stat().st_mode) if anchor_path.exists() else None
    if file_mode != 0o600:
        errors.append({"kind": "auditMode", "mode": oct(file_mode)})
    if anchor_mode not in (None, 0o600):
        errors.append({"kind": "anchorMode", "mode": oct(anchor_mode)})

    content = check_content(events, secrets, allowed_editor)
    if not content["pass"]:
        errors.append({"kind": "content"})
    return {
        "file": str(path),
        "events": len(events),
        "firstSeq": events[0].get("seq") if events else None,
        "lastSeq": events[-1].get("seq") if events else None,
        "globalHead": prev,
        "headAnchor": anchor,
        "sessions": [{"sessionId": sid, "count": s["events"], "sessionSeq": s["seq"], "head": s["prev"]}
                     for sid, s in sessions.items()],
        "types": dict(Counter(e.get("type") for e in events)),
        "fileMode": oct(file_mode),
        "anchorMode": oct(anchor_mode) if anchor_mode is not None else None,
        "content": content,
        "errors": errors,
        "pass": not errors,
    }


def main():
    qa = Path(sys.argv[1])
    secret_values = {
        "syntheticPassword": "FakePass-wspirit-025",
        "syntheticToken": "tok_FAKE_PRIVACY_025",
        "syntheticOtp": "482917",
        "syntheticApiKey": "sk-FAKE-PRIVACY-TEST-KEY-000000",
        "realInputText": "你好世界",
        "realInstruction": "打开文本编辑器输入你好世界并保存",
        "parentFakeOpenAi": "sk-FAKE-PARENT-OPENAI-000000",
        "parentFakeWordspirit": "sk-FAKE-PARENT-WLAPI-000000",
        "modelDoneReason": "FILE_BYTES_EXACTLY_MATCH_CONFIRMED_SECOND_TEXT",
        "modelClickReason": "启动后点击正文并确认焦点",
        "modelTypeReason": "输入确认文本",
        "modelSaveReason": "保存文件",
        "modelTargetEditor": "Mousepad 正文编辑区",
        "modelTargetBody": "Mousepad 正文",
        "syntheticTask": "普通任务",
        "syntheticInstruction": "合成隐私测试",
        "paymentModelReason": "普通下一步",
    }
    files = [qa / "rounds/privacy-e2e/audit.jsonl",
             qa / "rounds/privacy-e2e-secret-parent/audit.jsonl"]
    for index in ("01", "02", "03"):
        files.append(qa / f"rounds/mousepad-round-{index}/live-vision/audit.jsonl")
    files.append(qa / "rounds/mousepad-appimage-direct/live-vision/audit.jsonl")
    reports = []
    for path in files:
        allowed = ""
        if "mousepad" in str(path):
            allowed = str(path.parent.parent / "editor.txt")
        reports.append(verify_file(path, secret_values, allowed))
    summary = {
        "schema": "qa-independent-audit-v1",
        "method": "Python SHA-256 recomputation using documented global/session material; raw JSONL secret and forbidden-field scan",
        "pass": all(item["pass"] for item in reports),
        "files": reports,
    }
    out = qa / "evidence/audit-independent-verification.json"
    out.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"pass": summary["pass"], "files": [
        {"file": Path(r["file"]).name, "parent": Path(r["file"]).parent.name,
         "events": r["events"], "sessions": r["sessions"], "errors": r["errors"],
         "contentPass": r["content"]["pass"], "cjk": len(r["content"]["cjkStrings"]),
         "forbidden": len(r["content"]["forbiddenFields"]), "secretHits": len(r["content"]["secretHits"])}
        for r in reports]}, ensure_ascii=False, indent=2))
    return 0 if summary["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
