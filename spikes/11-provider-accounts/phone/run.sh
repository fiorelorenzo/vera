#!/bin/bash
# Can an Android app catch the return to localhost while the browser is in front of it?
# Builds the app without Gradle, starts an emulator of its own that changes nothing on disk, and tries after the
# person has taken a few seconds, then minutes. Needs the Android SDK and an AVD; costs nothing.
#   ./run.sh [seconds ...]      default: 3 90
set -euo pipefail
cd "$(dirname "$0")"
SDK=${ANDROID_HOME:-$HOME/Library/Android/sdk}
export JAVA_HOME=${JAVA_HOME:-"/Applications/Android Studio.app/Contents/jbr/Contents/Home"}
PATH="$JAVA_HOME/bin:$PATH"
tools=$(ls -d "$SDK"/build-tools/* | grep -v rc | tail -1)
jar=$(ls -d "$SDK"/platforms/android-*/android.jar | sort -V | head -1)
avd=${AVD:-$("$SDK/emulator/emulator" -list-avds | head -1)}
out=$(mktemp -d)
adb() { "$SDK/platform-tools/adb" -s emulator-5580 "$@"; }

javac -source 11 -target 11 -nowarn -classpath "$jar" -d "$out/classes" Main.java
"$tools/d8" --min-api 29 --lib "$jar" --output "$out" "$out"/classes/com/example/catchreturn/*.class
"$tools/aapt2" link --manifest AndroidManifest.xml -I "$jar" --min-sdk-version 29 --target-sdk-version 35 -o "$out/app.apk"
(cd "$out" && zip -q app.apk classes.dex)
"$tools/zipalign" -f 4 "$out/app.apk" "$out/aligned.apk"
keytool -genkeypair -keystore "$out/key" -storepass android -keypass android -alias k -keyalg RSA -dname CN=trial -validity 2 >/dev/null 2>&1
"$tools/apksigner" sign --ks "$out/key" --ks-pass pass:android --out "$out/signed.apk" "$out/aligned.apk"

# The stand-in's sign-in page: the person reads it, takes their time, taps "Authorize" and is sent to localhost.
mkdir "$out/site"
cat > "$out/site/index.html" <<'PAGE'
<meta name="viewport" content="width=device-width">
<a id="ok" style="display:block; font-size:2rem; line-height:80vh; text-align:center">Authorize</a>
<script>ok.href = "http://localhost:54545/callback?code=abc&state=" + location.search.slice(1)</script>
PAGE
python3 -m http.server 8123 --bind 127.0.0.1 --directory "$out/site" >"$out/site.log" 2>&1 &
site=$!
"$SDK/emulator/emulator" -avd "$avd" -port 5580 -read-only -no-window -no-audio -no-boot-anim >"$out/emulator.log" 2>&1 &
emulator=$!
trap 'adb emu kill >/dev/null 2>&1 || true; kill $site $emulator 2>/dev/null || true; rm -rf "$out"' EXIT
adb wait-for-device
until [ "$(adb shell getprop sys.boot_completed | tr -d '\r')" = 1 ]; do sleep 2; done
echo "Android $(adb shell getprop ro.build.version.release | tr -d '\r'), browser $(adb shell dumpsys package com.android.chrome | grep -m1 versionName | tr -d ' \r')"
# Chrome without its welcome screens.
adb shell 'echo "_ --disable-fre --no-first-run --no-default-browser-check" > /data/local/tmp/chrome-command-line'
adb shell am set-debug-app --persistent com.android.chrome
adb shell pm grant com.android.chrome android.permission.POST_NOTIFICATIONS
# The screen stays on, as with a person reading the page.
adb shell svc power stayon true
adb install -r "$out/signed.apk" >/dev/null
adb reverse tcp:8123 tcp:8123 >/dev/null
# A browser started for the first time on a fresh emulator takes half a minute to draw anything.
adb shell am start -a android.intent.action.VIEW -d "http://localhost:8123/?warm" com.android.chrome >/dev/null
sleep 40

for seconds in ${@:-3 90}; do
	adb shell am force-stop com.example.catchreturn
	adb logcat -c
	adb shell am start -n com.example.catchreturn/.Main --es url "http://localhost:8123/?after-$seconds" >/dev/null
	# The clock starts when the browser has asked for the page.
	until grep -q "after-$seconds " "$out/site.log"; do sleep 1; done
	sleep $((seconds + 8))
	# The middle of the screen is the link.
	read -r width height < <(adb shell wm size | grep -o '[0-9]*x[0-9]*' | tail -1 | tr x ' ')
	adb shell input tap $((width / 2)) $((height / 2))
	sleep 15
	frozen=$(adb shell dumpsys activity processes | grep -A60 'ProcessRecord{.*com.example.catchreturn' | grep -m1 -o 'isFrozen=[a-z]*' || true)
	if adb logcat -d -s CATCH | grep -q "state=after-$seconds"; then
		echo "after $seconds s with the browser in front: caught ($frozen)"
	else
		front=$(adb shell dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity' | grep -o 'com\.[a-z.]*' | head -1)
		echo "after $seconds s: NOT caught while the browser waits (in front: $front, $frozen)"
		# The person gives up waiting and goes back to the app.
		adb shell am start -n com.example.catchreturn/.Main >/dev/null
		sleep 5
		adb logcat -d -s CATCH | grep -q "state=after-$seconds" && echo "  caught once the app is back in front" || echo "  lost"
	fi
done
