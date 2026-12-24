import os
import runpy
import unittest
from pathlib import Path
import subprocess
import tempfile

HERE=Path(__file__).resolve().parent
verify=runpy.run_path(str(HERE/'verify.py'))['verify_proof']
candidate=runpy.run_path(str(HERE.parent/'source-build/verify-rc1-apk.py'))

class ProofTest(unittest.TestCase):
    def test_exact_identity(self):
        sha, digest='a'*40,'b'*64
        proof=dict(source=sha,apkSha256=digest,abi='x86_64',version='0.3.0-rc.2',
                   commit='3c8592f5417a5cb74e52832ac656260f3a3b58ee',nodeVersion='24.24.0',
                   versionName='0.15.0-preview-cua-avd93',versionCode=93,managedAndroidFlag=True,
                   stage='apk-not-device-tested',engine={'androidCua':dict(mode='managed-rc2',screenId='virtual-1',
                   traceTimings=False,profiles={'web':'x','headless':'y'})})
        verify(proof,sha,digest)
        for key,value in [('source','c'*40),('abi','arm64'),('versionCode',92),('managedAndroidFlag',False),('apkSha256','d'*64)]:
            with self.subTest(key=key),self.assertRaises(ValueError):
                verify(dict(proof,**{key:value}),sha,digest)
        text="package: name='com.dsharnessmobile.shell' versionCode='93' versionName='0.15.0-preview-cua-avd93'\nminSdkVersion:'28'\n"
        self.assertEqual(candidate['check_manifest'](text,cua_avd=True),(93,'0.15.0-preview-cua-avd93'))
        with self.assertRaises(ValueError):candidate['check_manifest'](text,cua92=True)
        env=dict(GITHUB_REF='refs/heads/native/cua93-avd-validation',GITHUB_EVENT_NAME='push',
                 GITHUB_SHA=sha,DSH_CUA_AVD_EXPECTED_SHA=sha,DSH_CUA_EXPECTED_SCREEN='virtual-1',DSH_CUA_EXPECTED_TIMINGS='false')
        check=candidate['check_cua_avd_source']
        check('x86_64','0.3.0-rc.2',sha,env)
        with self.assertRaises(ValueError):check('arm64','0.3.0-rc.2',sha,env)
        with self.assertRaises(ValueError):check('x86_64','0.3.0-rc.2',sha,dict(env,GITHUB_REF='refs/heads/main'))

    def test_one_shot_branch_request(self):
        script=HERE/'check-request.sh'
        with tempfile.TemporaryDirectory() as t:
            def git(*args):
                return subprocess.check_output(['git','-c','user.name=Test','-c','user.email=test@example.invalid',
                  '-c','commit.gpgsign=false',*args],cwd=t,text=True).strip()
            def commit():
                git('add','-A')
                git('commit','--allow-empty','-qm','fixture')
                return git('rev-parse','HEAD')
            def run(head,before,branch='native/cua93-avd-validation'):
                env=dict(os.environ,GITHUB_REF='refs/heads/'+branch,GITHUB_EVENT_NAME='push',GITHUB_SHA=head,
                         DSH_CUA_AVD_EXPECTED_SHA=head,BEFORE=before)
                return subprocess.run(['bash',script],cwd=t,env=env,capture_output=True).returncode
            git('init','-q')
            base=commit()
            path=Path(t)/'ci/candidates/rc2-x86-managed-avd.request'
            path.parent.mkdir(parents=True)
            path.write_text('rc2-x86_64-managed-avd93\n')
            head=commit()
            self.assertEqual(run(head,base),0)
            self.assertNotEqual(run(head,base,'main'),0)
            normal=commit()
            self.assertNotEqual(run(normal,head),0)
            retry=path.with_name('rc2-x86-managed-avd-recovery1.request')
            retry.write_text('rc2-x86_64-managed-avd93-recovery1\n')
            recovery=commit()
            self.assertEqual(run(recovery,normal),0)
            self.assertNotEqual(run(recovery,head),0)
            normal2=commit()
            retry2=path.with_name('rc2-x86-managed-avd-recovery2.request')
            retry2.write_text('rc2-x86_64-managed-avd93-recovery2\n')
            recovery2=commit()
            self.assertEqual(run(recovery2,normal2),0)
            self.assertNotEqual(run(recovery2,recovery),0)
            normal3=commit()
            retry3=path.with_name('rc2-x86-managed-avd-recovery3.request')
            retry3.write_text('rc2-x86_64-managed-avd93-recovery3\n')
            recovery3=commit()
            self.assertEqual(run(recovery3,normal3),0)
            self.assertNotEqual(run(recovery3,recovery2),0)
            normal4=commit()
            retry4=path.with_name('rc2-x86-managed-avd-recovery4.request')
            retry4.write_text('rc2-x86_64-managed-avd93-recovery4\n')
            recovery4=commit()
            self.assertEqual(run(recovery4,normal4),0)
            self.assertNotEqual(run(recovery4,recovery3),0)
            retry4.unlink()
            retry4_deleted=commit()
            retry4.write_text('rc2-x86_64-managed-avd93-recovery4\n')
            retry4_replayed=commit()
            self.assertNotEqual(run(retry4_replayed,retry4_deleted),0)
            retry3.unlink()
            retry3_deleted=commit()
            retry3.write_text('rc2-x86_64-managed-avd93-recovery3\n')
            retry3_replayed=commit()
            self.assertNotEqual(run(retry3_replayed,retry3_deleted),0)
            retry2.unlink()
            retry2_deleted=commit()
            retry2.write_text('rc2-x86_64-managed-avd93-recovery2\n')
            retry2_replayed=commit()
            self.assertNotEqual(run(retry2_replayed,retry2_deleted),0)
            retry.unlink()
            retry_deleted=commit()
            retry.write_text('rc2-x86_64-managed-avd93-recovery1\n')
            retry_replayed=commit()
            self.assertNotEqual(run(retry_replayed,retry_deleted),0)
            normal=retry_replayed
            path.unlink()
            deleted=commit()
            path.write_text('rc2-x86_64-managed-avd93\n')
            self.assertNotEqual(run(commit(),deleted),0)

if __name__=='__main__':unittest.main()
