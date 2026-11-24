.DEFAULT_GOAL := app

APP = build/Remy.app
VENDOR = build/vendor
# Where the old Remy lived. Same path, bundle id and signature, so the
# permissions the owner already gave Remy carry over.
INSTALL_APP = $(HOME)/remy-local/Remy.app

.PHONY: vendor build app install run clean

vendor:
	python3 -I ThirdParty/WebRTC/fetch.py "$(VENDOR)/WebRTC"
	ThirdParty/Vosk/fetch.sh "$(VENDOR)/Vosk"
	ThirdParty/Cua/fetch.sh "$(VENDOR)"

build: vendor
	swift build -c release

# One signed app from source: the release binary, LiveKit's WebRTC, Vosk and
# its model, and the pinned cua-driver, signed with the local identity so
# macOS keeps Remy's permissions across rebuilds.
app: build
	rm -rf "$(APP)"
	mkdir -p "$(APP)/Contents/MacOS" "$(APP)/Contents/Frameworks" "$(APP)/Contents/Resources/Vosk" "$(APP)/Contents/Resources/ThirdParty/CuaDriver"
	cp .build/release/Remy "$(APP)/Contents/MacOS/Remy"
	install_name_tool -add_rpath @executable_path/../Frameworks "$(APP)/Contents/MacOS/Remy"
	cp Info.plist "$(APP)/Contents/Info.plist"
	ditto "$(VENDOR)/WebRTC/LiveKitWebRTC.xcframework/macos-arm64_x86_64/LiveKitWebRTC.framework" "$(APP)/Contents/Frameworks/LiveKitWebRTC.framework"
	cp "$(VENDOR)/Vosk/libvosk.dylib" "$(APP)/Contents/Resources/Vosk/libvosk.dylib"
	ditto "$(VENDOR)/Vosk/model" "$(APP)/Contents/Resources/Vosk/model"
	cp "$(VENDOR)/cua-driver" "$(APP)/Contents/Resources/cua-driver"
	cp ThirdParty/Cua/LICENSE.md ThirdParty/Cua/THIRD_PARTY_NOTICES.md "$(APP)/Contents/Resources/ThirdParty/CuaDriver/"
	scripts/sign-app.sh "$(APP)"

# Replaces ~/remy-local/Remy.app. It doesn't launch it.
install: app
	@! pgrep -f "$(INSTALL_APP)/Contents/MacOS/" >/dev/null || (echo "Quit Remy first" >&2; exit 1)
	mkdir -p "$(dir $(INSTALL_APP))"
	rm -rf "$(INSTALL_APP)"
	ditto "$(APP)" "$(INSTALL_APP)"
	codesign --verify --deep --strict "$(INSTALL_APP)"

clean:
	rm -rf .build build
