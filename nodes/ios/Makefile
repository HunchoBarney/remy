# The iPhone app. Builds run one at a time on the shared Mac:
# every xcodebuild goes through the build lock.
LOCK = /usr/bin/lockf -k $(HOME)/.capy/work/swift-build.lock
XCODEGEN ?= xcodegen
DERIVED = build/derived

.PHONY: vendor project build device clean

vendor:
	python3 scripts/fetch-webrtc.py build/vendor/WebRTC

# PUSH=1 adds APNs and the notification extension (push.yml), for a paid team.
project: vendor
	REMY_PUSH_BUILD=$(if $(PUSH),true,false) $(XCODEGEN) generate --quiet

# Compiles for a device with no signing, to check the code.
build: project
	$(LOCK) xcodebuild -project Remy.xcodeproj -scheme Remy -destination generic/platform=iOS \
	  -derivedDataPath $(DERIVED) CODE_SIGNING_ALLOWED=NO -quiet build

# Signs with REMY_TEAM (his personal team, only with his go) and installs on DEVICE.
device: project
	test -n "$(REMY_TEAM)" && test -n "$(DEVICE)"
	$(LOCK) xcodebuild -project Remy.xcodeproj -scheme Remy -destination id=$(DEVICE) \
	  -derivedDataPath $(DERIVED) -allowProvisioningUpdates REMY_TEAM=$(REMY_TEAM) -quiet build
	xcrun devicectl device install app --device $(DEVICE) $(DERIVED)/Build/Products/Debug-iphoneos/Remy.app

clean:
	rm -rf build/derived Remy.xcodeproj
