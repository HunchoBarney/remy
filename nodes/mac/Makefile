.DEFAULT_GOAL := app

APP = build/Remy.app
RELEASE_APP = build/release/Remy.app
VENDOR = build/vendor
CODE_SERVER = $(VENDOR)/code-server
VERSION := $(shell /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" Info.plist)
BUILD := $(shell /usr/libexec/PlistBuddy -c "Print :CFBundleVersion" Info.plist)
DMG = build/Remy-$(VERSION).dmg
DSYM = $(APP:.app=.dSYM)
RELEASE_DSYM = build/Remy-$(VERSION)-$(BUILD).dSYM
# Where the old Remy lived. Same path, bundle id and signature, so the
# permissions the owner already gave Remy carry over.
INSTALL_APP = $(HOME)/remy-local/Remy.app
# HARDENED_RUNTIME=1 signs with the hardened runtime and the entitlements in
# scripts/release/entitlements (RELEASE.md). make dmg always does.
HARDENED_RUNTIME ?= 0
export HARDENED_RUNTIME

.PHONY: vendor build home code-server app check-release-version dmg release publish-update install run clean

vendor:
	python3 -I ThirdParty/WebRTC/fetch.py "$(VENDOR)/WebRTC"
	ThirdParty/Vosk/fetch.sh "$(VENDOR)/Vosk"
	ThirdParty/Cua/fetch.sh "$(VENDOR)"

build: vendor
	swift build -c release

# The Home window's React app (Home/), built to Home/dist for the app to bundle.
home:
ifdef RELEASE_COMMIT
	cd Home && npm ci --no-audit --no-fund && npm run build
else
	cd Home && { [ -d node_modules ] || npm ci --no-audit --no-fund; } && npm run build
endif

# Code's helper (CodeServer/README.md): the vendored T3 Code server as one Node
# executable, Remy's adapter beside it and its runtime node_modules. Cached on
# its inputs, so an unchanged tree skips the build.
code-server:
	scripts/build-code-server.sh "$(CODE_SERVER)" "$(VENDOR)"

# One signed app from source: the release binary, LiveKit's WebRTC, Sparkle,
# Vosk and its model, the pinned cua-driver and Code's helper with its pinned Codex, signed with the local
# identity (or SIGN_IDENTITY) so macOS keeps Remy's permissions across
# rebuilds. The dSYM stays in build/ to symbolicate crash reports.
app: build home code-server
	rm -rf "$(APP)"
	mkdir -p "$(APP)/Contents/MacOS" "$(APP)/Contents/Frameworks" "$(APP)/Contents/Resources/Vosk" "$(APP)/Contents/Resources/ThirdParty/CuaDriver" "$(APP)/Contents/Resources/ThirdParty/Sparkle" "$(APP)/Contents/Resources/ThirdParty/Madrid" "$(APP)/Contents/Resources/ThirdParty/SwiftTerm" "$(APP)/Contents/Resources/ThirdParty/T3Code" "$(APP)/Contents/Resources/ThirdParty/Codex" "$(APP)/Contents/Resources/CodeServer"
	cp .build/release/Remy "$(APP)/Contents/MacOS/Remy"
	install_name_tool -add_rpath @executable_path/../Frameworks "$(APP)/Contents/MacOS/Remy"
	cp Info.plist "$(APP)/Contents/Info.plist"
	if [ -n "$(RELEASE_COMMIT)" ]; then \
		/usr/libexec/PlistBuddy -c 'Add :RemyReleaseChannel string beta' \
			-c 'Add :RemyBuildCommit string $(RELEASE_COMMIT)' "$(APP)/Contents/Info.plist"; \
	fi
	python3 -I ThirdParty/WebRTC/fetch.py --verify-framework "$(VENDOR)/WebRTC/LiveKitWebRTC.xcframework/macos-arm64_x86_64/LiveKitWebRTC.framework"
	ditto "$(VENDOR)/WebRTC/LiveKitWebRTC.xcframework/macos-arm64_x86_64/LiveKitWebRTC.framework" "$(APP)/Contents/Frameworks/LiveKitWebRTC.framework"
	ditto .build/release/Sparkle.framework "$(APP)/Contents/Frameworks/Sparkle.framework"
	rm -rf "$(APP)/Contents/Frameworks/Sparkle.framework/XPCServices" "$(APP)/Contents/Frameworks/Sparkle.framework/Versions/B/XPCServices"
	ThirdParty/Vosk/fetch.sh --verify "$(VENDOR)/Vosk"
	cp "$(VENDOR)/Vosk/libvosk.dylib" "$(APP)/Contents/Resources/Vosk/libvosk.dylib"
	ditto "$(VENDOR)/Vosk/model" "$(APP)/Contents/Resources/Vosk/model"
	ditto Home/dist "$(APP)/Contents/Resources/Home"
	ditto .build/release/PermissionFlow_PermissionFlow.bundle "$(APP)/Contents/Resources/PermissionFlow_PermissionFlow.bundle"
	cp "$(VENDOR)/cua-driver" "$(APP)/Contents/Resources/cua-driver"
	cp scripts/remove-remy.sh "$(APP)/Contents/Resources/remove-remy.sh"
	ditto "$(CODE_SERVER)/remy-code-server" "$(APP)/Contents/Resources/CodeServer/remy-code-server"
	ditto "$(CODE_SERVER)/remy-code-server-adapter.mjs" "$(APP)/Contents/Resources/CodeServer/remy-code-server-adapter.mjs"
	ditto "$(CODE_SERVER)/node_modules" "$(APP)/Contents/Resources/CodeServer/node_modules"
	ditto "$(CODE_SERVER)/codex" "$(APP)/Contents/Resources/CodeServer/codex"
	ln -s ../Resources/CodeServer/remy-code-server "$(APP)/Contents/MacOS/remy-code-server"
	cp "$(CODE_SERVER)/licenses/T3CODE-LICENSE" "$(APP)/Contents/Resources/ThirdParty/T3Code/LICENSE"
	cp "$(CODE_SERVER)/licenses/NODE-LICENSE" "$(APP)/Contents/Resources/ThirdParty/T3Code/NODE-LICENSE"
	cp ThirdParty/Cua/LICENSE.md ThirdParty/Cua/THIRD_PARTY_NOTICES.md "$(APP)/Contents/Resources/ThirdParty/CuaDriver/"
	cp ThirdParty/Sparkle/LICENSE ThirdParty/Sparkle/README.md "$(APP)/Contents/Resources/ThirdParty/Sparkle/"
	cp ThirdParty/Madrid/LICENSE.md "$(APP)/Contents/Resources/ThirdParty/Madrid/"
	cp ThirdParty/SwiftTerm/LICENSE.md "$(APP)/Contents/Resources/ThirdParty/SwiftTerm/"
	cp ThirdParty/Codex/LICENSE ThirdParty/Codex/NOTICE ThirdParty/Codex/RIPGREP-LICENSE-MIT ThirdParty/Codex/RIPGREP-UNLICENSE ThirdParty/Codex/PCRE2-LICENCE ThirdParty/Codex/V8-LICENSE ThirdParty/Codex/ICU-LICENSE "$(APP)/Contents/Resources/ThirdParty/Codex/"
	ThirdParty/Vosk/fetch.sh --verify "$(APP)/Contents/Resources/Vosk"
	python3 -I ThirdParty/WebRTC/fetch.py --verify-framework "$(APP)/Contents/Frameworks/LiveKitWebRTC.framework"
	scripts/sign-app.sh "$(APP)"
	rm -rf "$(DSYM)"
	dsymutil .build/release/Remy -o "$(DSYM)"

check-release-version:
	python3 -I -B ../../scripts/ci/check-release-version.py release mac

release: dmg

# The drag-to-Applications DMG, hardened and signed like the app, then
# notarized and stapled when REMY_TEAM_ID and REMY_NOTARY_PROFILE are set (a
# no-op until Remy has a Developer ID). RELEASE.md has the whole release.
dmg: override RELEASE_COMMIT := $(shell git rev-parse --verify HEAD)
dmg: check-release-version
	$(MAKE) APP="$(RELEASE_APP)" DSYM="$(RELEASE_DSYM)" HARDENED_RUNTIME=1 RELEASE_COMMIT="$(RELEASE_COMMIT)" app
	@test "$$(git rev-parse --verify HEAD)" = "$(RELEASE_COMMIT)" && \
		status=$$(git status --porcelain --untracked-files=all) && [ -z "$$status" ] || \
		{ echo "dmg: the release checkout changed during the build" >&2; exit 1; }
	scripts/release/make-dmg.sh "$(RELEASE_APP)" "$(DMG)"
	scripts/release/notarize.sh "$(DMG)"
	@printf 'Release source: %s\n' "$(RELEASE_COMMIT)"
	@shasum -a 256 "$(DMG)"

# Owner only: signs the DMG and appcast with the Keychain's EdDSA key and
# publishes both to R2 (scripts/release/publish-update.sh).
publish-update:
	scripts/release/publish-update.sh "$(DMG)"

# Replaces ~/remy-local/Remy.app. It doesn't launch it.
install: check-release-version
	@! pgrep -f "$(INSTALL_APP)/Contents/MacOS/" >/dev/null || (echo "Quit Remy first" >&2; exit 1)
	$(MAKE) app
	mkdir -p "$(dir $(INSTALL_APP))"
	rm -rf "$(INSTALL_APP)"
	ditto "$(APP)" "$(INSTALL_APP)"
	codesign --verify --deep --strict "$(INSTALL_APP)"

clean:
	rm -rf .build build
