import copy
import importlib.util
import unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('reuse',Path(__file__).with_name('verify-reuse.py'))
reuse=importlib.util.module_from_spec(spec)
spec.loader.exec_module(reuse)
class ReuseTest(unittest.TestCase):
    def test_original_artifact_identity(self):
        meta=dict(id=reuse.ARTIFACT_ID,name='dsh-mobile-apk-x86_64-cua-avd93',
                  expired=False,digest='sha256:'+reuse.ZIP_SHA,
                  workflow_run=dict(id=reuse.RUN_ID,head_sha=reuse.SOURCE))
        reuse.verify_archive_meta(meta)
        for change in [dict(id=12),dict(name='wrong'),dict(expired=True),dict(digest='sha256:'+'0'*64),
                       dict(workflow_run=dict(id='12',head_sha=reuse.SOURCE)),
                       dict(workflow_run=dict(id=reuse.RUN_ID,head_sha='0'*40))]:
            with self.subTest(change=change),self.assertRaises(ValueError):
                reuse.verify_archive_meta(dict(meta,**change))
    def test_only_test_harness_changes(self):
        reuse.verify_reuse_paths(list(reuse.ALLOWED))
        for bad in [[reuse.MARKER,'app/src/main/java/Phone.kt'],[reuse.MARKER,'scripts/build-snapshot-013.mjs'],
                    ['scripts/cua-avd/run.mjs']]:
            with self.assertRaises(ValueError): reuse.verify_reuse_paths(bad)
if __name__=='__main__':unittest.main()
