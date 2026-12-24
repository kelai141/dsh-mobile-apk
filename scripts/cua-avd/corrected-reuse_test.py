import importlib.util
import unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('corrected',Path(__file__).with_name('verify-corrected-reuse.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class CorrectedReuse(unittest.TestCase):
    def test_exact_paths(self):
        m.verify_paths(m.ALLOWED)
        with self.assertRaises(ValueError):m.verify_paths(m.ALLOWED- {m.TEST_SOURCE})
        with self.assertRaises(ValueError):m.verify_paths(m.ALLOWED|{'app/src/main/java/Control.kt'})
    def test_exact_artifact(self):
        meta=dict(id=m.ARTIFACT_ID,name='dsh-mobile-apk-x86_64-cua-avd93',expired=False,digest='sha256:'+m.ZIP_SHA,
                  workflow_run=dict(id=m.RUN_ID,head_sha=m.SOURCE))
        m.verify_meta(meta)
        for bad in [dict(id=17772338310),dict(digest='sha256:'+'0'*64),dict(expired=True),dict(workflow_run=dict(id=m.RUN_ID,head_sha='0'*40))]:
            with self.assertRaises(ValueError):m.verify_meta(dict(meta,**bad))
if __name__=='__main__':unittest.main()
