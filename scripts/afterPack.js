// Stamps the app icon and version info onto the exe (no wine needed, uses resedit).
const fs = require('fs');
const path = require('path');
module.exports = async (context) => {
  const ResEdit = require('resedit');
  const exePath = path.join(context.appOutDir, context.packager.appInfo.productFilename + '.exe');
  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath));
  const res = ResEdit.NtExecutableResource.from(exe);
  const ico = ResEdit.Data.IconFile.from(fs.readFileSync(path.join(__dirname, '..', 'build', 'icon.ico')));
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const id = groups.length ? groups[0].id : 1, lang = groups.length ? groups[0].lang : 1033;
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, id, lang, ico.icons.map((i) => i.data));
  const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
  if (vi) {
    const v = context.packager.appInfo.version;
    vi.setStringValues({ lang: 1033, codepage: 1200 }, {
      ProductName: 'Crashed Live', FileDescription: 'Crashed Live', InternalName: 'Crashed Live',
      OriginalFilename: 'Crashed Live.exe', CompanyName: '', LegalCopyright: 'Unofficial. Not affiliated with Riot Games.',
      FileVersion: v, ProductVersion: v,
    });
    vi.outputToResourceEntries(res.entries);
  }
  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
};
