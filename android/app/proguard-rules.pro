# What the release build must not rename or remove, beyond what the build works out itself.
#
# The app's own activities and the library classes Android starts by name are declared in the
# manifest; the build keeps those. The AndroidX libraries bring rules of their own.
# android-browser-helper brings none. It needs one, for the single component name it puts
# together in code rather than reading it from the manifest:
#
#   ManageDataLauncherActivity.addSiteSettingsShortcut() enables or disables the component
#   "<application id>/com.google.androidbrowserhelper.trusted.ManageDataLauncherActivity" on
#   every launch, building the name with new ComponentName(context, ManageDataLauncherActivity.class).
#   The manifest declares that name as an alias of ManageDataActivity. Were the class renamed
#   or folded into its subclass, the name would no longer exist and every launch would end in
#   an IllegalArgumentException.
#
# Checked against android-browser-helper 2.8.0 by inspecting a release APK (classes in the dex,
# mapping.txt); check again when the library is updated.
-keep class com.google.androidbrowserhelper.trusted.ManageDataLauncherActivity
