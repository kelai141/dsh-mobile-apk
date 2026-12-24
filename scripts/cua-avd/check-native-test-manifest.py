"""Check the actual compiled test APK instrumentation target with AAPT2 xmltree."""
import re
import subprocess
import sys
def check(text):
    stack=[]; instrumentations=[]; attrs=None; root_package=None
    for line in text.splitlines():
        element=re.match(r'^(\s*)E:\s+(\S+)',line)
        if element:
            indent=len(element[1]);name=element[2]
            while stack and stack[-1][0]>=indent:stack.pop()
            attrs=None
            if name=='instrumentation':
                if [x[1] for x in stack]!=['manifest']:raise ValueError('nested instrumentation')
                attrs={};instrumentations.append(attrs)
            stack.append((indent,name))
            continue
        if [x[1] for x in stack]==['manifest']:
            package=re.match(r'\s*A: package="([^"]+)"',line)
            if package:root_package=package[1]
        if attrs is not None:
            attr=re.match(r'\s*A: (?:http://schemas.android.com/apk/res/android:|android:)(name|targetPackage)\(0x(01010003|01010021)\)="([^"]+)"(?: \(Raw: "[^"]+"\))?\s*$',line)
            if attr:
                name,resid,value=attr.groups()
                if name in attrs or (name=='name' and resid!='01010003') or (name=='targetPackage' and resid!='01010021'):raise ValueError('wrong instrumentation attribute')
                attrs[name]=value
    if root_package!='com.dsharnessmobile.shell.test' or instrumentations!=[{'name':'androidx.test.runner.AndroidJUnitRunner','targetPackage':'com.dsharnessmobile.shell'}]:
        raise ValueError('wrong exact test APK manifest/target')
if __name__=='__main__':
    check(subprocess.check_output(['aapt2','dump','xmltree','--file','AndroidManifest.xml',sys.argv[1]],text=True))
    print('Verified actual compiled instrumentation manifest and exact target')
