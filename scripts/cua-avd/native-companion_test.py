import importlib.util
import unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('companion',Path(__file__).with_name('verify-native-companion.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class Companion(unittest.TestCase):
    def test_exact_archive_layout(self):
        m.verify_names(list(m.INPUT|{'test.apk.idsig'}))
        for bad in [list(m.INPUT),list(m.INPUT|{'extra','test.apk.idsig'}),['source.txt','SHA256SUMS','test.apk','../test.apk.idsig']]:
            with self.assertRaises(ValueError):m.verify_names(bad)
    def test_exact_metadata(self):
        meta=dict(id=m.ARTIFACT_ID,name='managed-cua-corrected-native-test-apk',expired=False,digest='sha256:'+m.ZIP_SHA,
            workflow_run=dict(id=m.RUN_ID,head_sha=m.SOURCE))
        m.verify_meta(meta)
        with self.assertRaises(ValueError):m.verify_meta(dict(meta,id=17780477573))
        with self.assertRaises(ValueError):m.verify_meta(dict(meta,digest='sha256:'+'0'*64))
if __name__=='__main__':unittest.main()
