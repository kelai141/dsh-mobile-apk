"""Check the archive during the hard-manifest pass shared by every APK builder."""
import hashlib
import json
from pathlib import Path
import re


SCRIPTS = Path(__file__).resolve().parent
ENGINE = 'usr/lib/node_modules/@deepseek-ai/dsh'
MODULES = ENGINE + '/node_modules/'
PACKAGE = re.compile(r'(?:^|/)node_modules/(@deepseek-ai/[^/]+|@earendil-works/pi-ai)/package\.json$')


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8'))


def require(ok, detail):
    if not ok:
        raise ValueError('Harness baseline: ' + detail)


def inventory_hash(packages):
    return hashlib.sha256(json.dumps(packages, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


class SnapshotBaseline:
    """No second extraction. Bind the reviewed inputs to the actual embedded package identities."""

    def __init__(self, scripts=SCRIPTS):
        pin = read_json(scripts / 'source-build/harness-040rc1.json')
        contract = read_json(scripts / 'contract.json')
        overlay = read_json(scripts / 'snapshot-config/engine-overlay.json')
        version = pin['version']
        source = contract['upstream']
        require(source['tag'] == source['describe'] == 'dsh-v' + version and
                contract['baseline'] == source['rootVersion'] == overlay['engineVersion'] == version,
                'tag, contract and overlay disagree')
        require(pin['commit'] == source['commit'] == overlay['assemblyInventory']['sourceCommit'] and
                re.fullmatch('[0-9a-f]{40}', pin['commit']) and
                re.fullmatch('[0-9a-f]{64}', pin['lockSha256']), 'upstream source or lock mismatch')
        require(pin['packageManager'] == source['packageManager'] and pin['enginesNode'] == source['enginesNode'],
                'toolchain mismatch')
        require(overlay['rootPackage'] == {'name': '@deepseek-ai/dsh', 'version': version}, 'wrong root package')
        packages = overlay['packages']
        if inventory_hash(packages) != pin['packagesSha256']:
            # Source builds reinsert the omitted packages in a different order.
            original = scripts.parent / '.deploy-tmp/source-build/engine-overlay.original.json'
            saved = read_json(original)['packages'] if original.is_file() else {}
            require(saved == packages and inventory_hash(saved) == pin['packagesSha256'], 'package inventory drift')
        require(overlay['pins']['@earendil-works/pi-ai'] == pin['piAi'], 'pi-ai pin mismatch')
        for framework, expected in pin['framework'].items():
            require(contract[framework] == packages['@deepseek-ai/' + framework] == expected,
                    'wrong framework ' + framework)
        self.expected = {name: v for name, v in packages.items() if name.startswith('@deepseek-ai/')}
        require(all(v == version for name, v in self.expected.items() if name.startswith('@deepseek-ai/dsh-')),
                'mixed first-party package pins')
        self.expected['@deepseek-ai/dsh'] = version
        self.expected['@earendil-works/pi-ai'] = pin['piAi']
        self.required = {ENGINE + '/package.json' if name == '@deepseek-ai/dsh'
                         else MODULES + name + '/package.json' for name in self.expected}
        self.seen = set()
        self.identity = {k: pin[k] for k in ('version', 'commit', 'lockSha256', 'packagesSha256')}

    def observe(self, path, item, tar, data):
        if not path.startswith(ENGINE + '/') or not path.endswith('/package.json'):
            return
        match = PACKAGE.search(path)
        if not match:
            return
        name = match.group(1)
        if name not in self.expected:
            require(not name.startswith('@deepseek-ai/dsh-'), 'unregistered engine package ' + path)
            return
        require(item.isfile() and path not in self.seen and item.size <= 2 * 1024 * 1024,
                'invalid or duplicate metadata ' + path)
        manifest = json.loads(data if data is not None else tar.extractfile(item).read())
        require(manifest.get('name') == name and manifest.get('version') == self.expected[name],
                'wrong package in ' + path + ', expected ' + name + '@' + self.expected[name])
        self.seen.add(path)

    def finish(self):
        missing = self.required - self.seen
        require(not missing, 'missing package metadata ' + ', '.join(sorted(missing)[:5]))
        return self.identity
