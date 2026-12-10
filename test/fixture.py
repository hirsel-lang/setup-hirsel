#!/usr/bin/env python3
"""Build synthetic signed release data for the native Action qualification."""

import argparse
import base64
from hashlib import sha256
import io
import json
from pathlib import Path
import shutil
import sys
import subprocess
import tarfile

VERSIONS = ("1.0.0", "1.1.0-rc.10")


def write_json(path, value):
    path.write_text(json.dumps(value, separators=(",", ":")) + "\n", encoding="utf-8")


def generate(source, signer, launcher, compiler, output, host, run):
    sys.path.insert(0, str(source / "tools/toolchain-dist/fixtures"))
    import synthetic_releases as fixture

    # Keep the distribution fixture's fake version probes. Every compiler
    # operation under qualification runs the real compiler inside the archive.
    marker = 'elif sys.argv[1:2] in (["serve"], ["build"], ["check"])'
    replacement = 'elif sys.argv[1:2] in (["check"], ["lock"], ["test"], ["vendor"])'
    if fixture.COMPILER.count(marker) != 1:
        raise ValueError("the upstream fixture compiler delegation changed")
    fixture.COMPILER = fixture.COMPILER.replace(marker, replacement)

    catalog = output / "catalog"
    assets = output / "assets"
    for subdir in ("tags", "records"):
        (catalog / subdir).mkdir(parents=True)
    binary = output / "hirsel-launcher"
    shutil.copy2(launcher, binary)
    write_assets_table(output, host)
    payload = output / "payload.json"

    def qualify(archive):
        # For a real Actions cache, cold must be cold even after a workflow rerun.
        data = run.encode()
        member = tarfile.TarInfo("qualification-run.txt")
        member.size = len(data)
        archive.addfile(member, io.BytesIO(data))

    def sign(*arguments):
        return subprocess.check_output([signer, *arguments])

    def key(label):
        # Public, fixture-only keys as in the signed-release format's corpus.
        seed = sha256(("setup-hirsel public test key " + label).encode()).digest()
        der = output / (label + ".der")
        der.write_bytes(bytes.fromhex("302e020100300506032b657004220420") + seed)
        der.chmod(0o600)
        pub = subprocess.check_output(["openssl", "pkey", "-in", der, "-inform", "DER", "-pubout", "-outform", "DER"])
        assert pub[:-32] == bytes.fromhex("302a300506032b6570032100")
        return der, pub[-32:]

    root_key, root_pub = key("root")
    record_key, record_pub = key("record")
    root = output / "root.pub"
    root.write_bytes(root_pub)
    grants = catalog / "keys.json"
    write_json(payload, {"schema": 2, "sequence": 1, "keys": [
        {"public_key": base64.b64encode(record_pub).decode(), "role": "record", "scope": "*"},
    ]})
    grants.write_bytes(sign("authorize", root_key, payload))
    for name in ("pinned", "explicit", "unpinned", "bad-signature"):
        (output / "projects" / name / "src").mkdir(parents=True)
    for version, name in zip(VERSIONS, ("pinned", "explicit"), strict=True):
        def contents(archive):
            qualify(archive)
            if name == "pinned":
                archive.add(compiler, arcname="native/hirsel")

        sums = fixture.write_release(assets, version, targets=(host,), extra=contents)
        tag = "v" + version
        archive = assets / f"hirsel-{tag}-{host}.tar.gz"
        digest = sha256(archive.read_bytes()).hexdigest()
        write_json(payload, {
            "schema": 2, "tag": tag, "commit": "0" * 40,
            "published_at": 1_700_000_000, "class": "pre" if "-" in version else "stable",
            "sums_sha256": sha256(sums).hexdigest(), "hosts": [{
                "host": host, "name": archive.name, "size": archive.stat().st_size,
                "sha256": digest, "targets": [host], "assets": [],
            }],
        })
        envelope = sign("sign-record", root, grants, record_key, tag, payload)
        record = sha256(base64.b64decode(json.loads(envelope)["payload"])).hexdigest()
        (catalog / "tags" / f"{tag}.json").write_bytes(envelope)
        (catalog / "records" / f"{record}.json").write_bytes(envelope)
        path = output / "projects" / name / "hirsel.hcfg"
        path.write_text(f'pkg_v1.Package(name: "local/example", version: "1.0.0", min_hirsel: "0.4.4", charge: ChargeV1, '
                        'sources: [("src/main.hirsel", "main")], dependencies: [], '
                        'tests: Some(Tests(sources: [], root_limit: Some(67108864), grants: [], runs: [])), '
                        f'toolchain: Some(ToolchainPin(request: "{version}", release: "{version}", '
                        f'record_sha256: "{record}")))\n', encoding="utf-8")
        if name == "pinned":
            bad = json.loads(envelope)
            signature = bytearray(base64.b64decode(bad["signature"]))
            signature[0] ^= 1
            bad["signature"] = base64.b64encode(signature).decode()
            directory = output / "bad-catalog"
            for subdir in ("tags", "records"):
                (directory / subdir).mkdir(parents=True)
            (directory / "keys.json").write_bytes(grants.read_bytes())
            write_json(directory / "tags" / f"{tag}.json", bad)
            write_json(directory / "records" / f"{record}.json", bad)
            (output / "projects/bad-signature/hirsel.hcfg").write_bytes(path.read_bytes())
    (output / "projects/unpinned/hirsel.hcfg").write_text(
        'pkg_v1.Package(name: "local/example", version: "1.0.0", min_hirsel: "0.4.4", charge: ChargeV1, '
        'sources: [("src/main.hirsel", "main")], dependencies: [])\n', encoding="utf-8")
    for name in ("pinned", "explicit", "unpinned", "bad-signature"):
        (output / "projects" / name / "src/main.hirsel").write_text(
            'pub fn sample() -> u64 {\n    1u64\n}\n', encoding="utf-8")
    for secret in (root_key, record_key, payload):
        secret.unlink()


def write_assets_table(output, host):
    binary = output / "hirsel-launcher"
    write_json(output / "launcher-assets.json", {
        host: {"url": binary.as_uri(), "sha256": sha256(binary.read_bytes()).hexdigest()},
    })


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("host", choices=("aarch64-apple-darwin", "x86_64-unknown-linux-gnu"))
    parser.add_argument("--source", type=Path)
    parser.add_argument("--signer", type=Path)
    parser.add_argument("--launcher", type=Path)
    parser.add_argument("--compiler", type=Path)
    parser.add_argument("--run")
    args = parser.parse_args()
    output = args.output.resolve()
    if args.source and args.signer and args.launcher and args.compiler and args.run:
        generate(args.source.resolve(), args.signer.resolve(), args.launcher.resolve(),
                 args.compiler.resolve(), output, args.host, args.run)
    elif not (args.source or args.signer or args.launcher or args.compiler or args.run):
        write_assets_table(output, args.host)
    else:
        parser.error("provide all five generation options or none to rebase the local launcher table")
