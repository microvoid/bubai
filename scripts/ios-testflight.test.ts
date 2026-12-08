import { describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ascPublish,
  buildExportOptionsPlist,
  createAscJwt,
  installProfile,
  parseMobileProvision,
  parseTag,
  parseXmlPlist,
  patchInfoPlist,
  patchPbxprojReleaseConfig,
  stripApsEntitlement,
} from './ios-testflight.mjs';

function makeTestEcKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { privateKeyPem, publicKey };
}

function makeFakeMobileProvisionBuffer({
  uuid,
  name,
  teamId,
  expirationDate,
  appId = `${teamId}.com.bubai.app`,
}: {
  uuid: string;
  name: string;
  teamId: string;
  expirationDate: string;
  appId?: string;
}): Buffer {
  const prefix = Buffer.from([
    0x30, 0x82, 0x05, 0x20, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02,
    0xa0, 0x82, 0x05, 0x11,
  ]);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>AppIDName</key>
\t<string>Bubai App</string>
\t<key>Entitlements</key>
\t<dict>
\t\t<key>application-identifier</key>
\t\t<string>${appId}</string>
\t\t<key>beta-reports-active</key>
\t\t<true/>
\t</dict>
\t<key>ExpirationDate</key>
\t<date>${expirationDate}</date>
\t<key>Name</key>
\t<string>${name}</string>
\t<key>TeamIdentifier</key>
\t<array>
\t\t<string>${teamId}</string>
\t</array>
\t<key>UUID</key>
\t<string>${uuid}</string>
</dict>
</plist>`;
  const suffix = Buffer.from([0x31, 0x82, 0x01, 0x02, 0x00, 0xff, 0xaa, 0xbb, 0xcc, 0xdd]);
  return Buffer.concat([prefix, Buffer.from(xml, 'utf8'), suffix]);
}

function makeMockResponse(status: number, body: unknown = null) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    text: async () => (body === null ? '' : JSON.stringify(body)),
  };
}

describe('ios-testflight helpers', () => {
  describe('parseTag', () => {
    it('parses valid ios-v<version>-<build> tags', () => {
      expect(parseTag('ios-v1.0.0-26')).toEqual({
        tag: 'ios-v1.0.0-26',
        version: '1.0.0',
        build: '26',
        buildNumber: 26,
      });
      expect(parseTag('ios-v2.3.10-105')).toEqual({
        tag: 'ios-v2.3.10-105',
        version: '2.3.10',
        build: '105',
        buildNumber: 105,
      });
    });

    it('rejects invalid tags', () => {
      const invalidTags = [
        'ios-v1.0.0-0',
        'ios-v1.0-1',
        'v1.0.0-26',
        'ios-v1.0.0',
        'ios-v1.0.0-01',
        '',
      ];
      for (const badTag of invalidTags) {
        expect(() => parseTag(badTag)).toThrow();
      }
    });
  });

  describe('parseMobileProvision', () => {
    const fixedNow = new Date('2026-06-01T00:00:00Z');

    it('extracts metadata for an unexpired profile wrapped in binary CMS bytes', () => {
      const buf = makeFakeMobileProvisionBuffer({
        uuid: '11111111-2222-3333-4444-555555555555',
        name: 'Bubai App Store',
        teamId: 'ABC123XYZ9',
        expirationDate: '2027-06-01T12:00:00Z',
      });

      const meta = parseMobileProvision(buf, fixedNow);
      expect(meta).toMatchObject({
        uuid: '11111111-2222-3333-4444-555555555555',
        name: 'Bubai App Store',
        teamId: 'ABC123XYZ9',
        teamIdentifiers: ['ABC123XYZ9'],
        expirationDate: '2027-06-01T12:00:00.000Z',
        expired: false,
        applicationIdentifier: 'ABC123XYZ9.com.bubai.app',
      });
    });

    it('detects an expired profile accurately', () => {
      const buf = makeFakeMobileProvisionBuffer({
        uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        name: 'Bubai Expired Profile',
        teamId: 'ABC123XYZ9',
        expirationDate: '2026-05-01T00:00:00Z',
      });

      const meta = parseMobileProvision(buf, fixedNow);
      expect(meta).toMatchObject({
        uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        name: 'Bubai Expired Profile',
        teamId: 'ABC123XYZ9',
        expirationDate: '2026-05-01T00:00:00.000Z',
        expired: true,
      });
    });
  });

  describe('installProfile', () => {
    const fixedNow = new Date('2026-06-01T00:00:00Z');
    const profileUuid = '11111111-2222-3333-4444-555555555555';
    const profileBuf = makeFakeMobileProvisionBuffer({
      uuid: profileUuid,
      name: 'Bub AI App Store 20261010',
      teamId: '6N936X468K',
      expirationDate: '2027-06-01T12:00:00Z',
    });
    const base64Content = profileBuf.toString('base64');

    it('writes to both Xcode 16+/26 and legacy directories by default and returns profilePaths', () => {
      const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-ios-profile-home-'));
      try {
        const installed = installProfile({
          base64Content,
          homeDir: tmpHome,
          expectedName: 'Bub AI App Store 20261010',
          expectedTeam: '6N936X468K',
          now: fixedNow,
        });

        const expectedPrimary = path.join(
          tmpHome,
          'Library',
          'Developer',
          'Xcode',
          'UserData',
          'Provisioning Profiles',
          `${profileUuid}.mobileprovision`,
        );
        const expectedLegacy = path.join(
          tmpHome,
          'Library',
          'MobileDevice',
          'Provisioning Profiles',
          `${profileUuid}.mobileprovision`,
        );

        expect(installed.profilePath).toBe(expectedPrimary);
        expect(installed.legacyProfilePath).toBe(expectedLegacy);
        expect(installed.profilePaths).toEqual([expectedPrimary, expectedLegacy]);

        for (const p of installed.profilePaths) {
          expect(fs.existsSync(p)).toBe(true);
          expect(fs.readFileSync(p).equals(profileBuf)).toBe(true);
          expect(fs.statSync(p).mode & 0o777).toBe(0o600);
        }
      } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    });

    it('writes only to the custom outputDir when specified', () => {
      const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-ios-profile-custom-'));
      try {
        const installed = installProfile({
          base64Content,
          outputDir: customDir,
          expectedName: 'Bub AI App Store 20261010',
          expectedTeam: '6N936X468K',
          now: fixedNow,
        });

        const expectedPath = path.join(customDir, `${profileUuid}.mobileprovision`);
        expect(installed.profilePath).toBe(expectedPath);
        expect(installed.legacyProfilePath).toBeNull();
        expect(installed.profilePaths).toEqual([expectedPath]);
        expect(fs.existsSync(expectedPath)).toBe(true);
        expect(fs.readFileSync(expectedPath).equals(profileBuf)).toBe(true);
        expect(fs.statSync(expectedPath).mode & 0o777).toBe(0o600);
      } finally {
        fs.rmSync(customDir, { recursive: true, force: true });
      }
    });

    it('writes profile_path and legacy_profile_path to --github-output in default mode', () => {
      const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bubai-ios-profile-cli-'));
      const githubOutputFile = path.join(tmpHome, 'github-output.txt');
      const scriptPath = fileURLToPath(new URL('./ios-testflight.mjs', import.meta.url));
      try {
        execFileSync(
          'node',
          [
            scriptPath,
            'install-profile',
            '--base64-env',
            'TEST_PROFILE_B64',
            '--expected-name',
            'Bub AI App Store 20261010',
            '--expected-team',
            '6N936X468K',
            '--github-output',
            githubOutputFile,
          ],
          {
            env: {
              ...process.env,
              HOME: tmpHome,
              TEST_PROFILE_B64: base64Content,
            },
            encoding: 'utf8',
          },
        );

        const expectedPrimary = path.join(
          tmpHome,
          'Library',
          'Developer',
          'Xcode',
          'UserData',
          'Provisioning Profiles',
          `${profileUuid}.mobileprovision`,
        );
        const expectedLegacy = path.join(
          tmpHome,
          'Library',
          'MobileDevice',
          'Provisioning Profiles',
          `${profileUuid}.mobileprovision`,
        );

        const outputText = fs.readFileSync(githubOutputFile, 'utf8');
        expect(outputText).toContain(`profile_path=${expectedPrimary}\n`);
        expect(outputText).toContain(`legacy_profile_path=${expectedLegacy}\n`);
        expect(fs.existsSync(expectedPrimary)).toBe(true);
        expect(fs.existsSync(expectedLegacy)).toBe(true);
      } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    });

    it('never invokes the macOS security CLI (no keychain/cms shell-outs)', () => {
      const scriptSource = fs.readFileSync(
        new URL('./ios-testflight.mjs', import.meta.url),
        'utf8',
      );
      expect(scriptSource).not.toMatch(/\bsecurity\s+cms\b/);
      expect(scriptSource).not.toMatch(
        /\b(?:execFileSync|execFile|execSync|exec|spawnSync|spawn)\s*\(\s*['"`]security['"`]/,
      );
    });
  });

  describe('patchPbxprojReleaseConfig', () => {
    const appDebugBlock = `\t\t13B07F941A680F5B00A75B9A /* Debug */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbaseConfigurationReference = CF097EE63A0BF6551ACE89A0 /* Pods-Bubai.debug.xcconfig */;
\t\t\tbuildSettings = {
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tCURRENT_PROJECT_VERSION = 1;
\t\t\t\tDEVELOPMENT_TEAM = DEBUGTEAM1;
\t\t\t\tMARKETING_VERSION = 0.9.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.bubai.app;
\t\t\t};
\t\t\tname = Debug;
\t\t};`;

    const appReleaseBlock = `\t\t13B07F951A680F5B00A75B9A /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbaseConfigurationReference = 7A104265CC2DF193ED830BDA /* Pods-Bubai.release.xcconfig */;
\t\t\tbuildSettings = {
\t\t\t\tASSETCATALOG_COMPILER_APPICON_NAME = AppIcon;
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tCURRENT_PROJECT_VERSION = 1;
\t\t\t\tDEVELOPMENT_TEAM = OLDTEAM001;
\t\t\t\tINFOPLIST_FILE = Bubai/Info.plist;
\t\t\t\tMARKETING_VERSION = 0.9.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.bubai.app;
\t\t\t};
\t\t\tname = Release;
\t\t};`;

    const otherTargetReleaseBlock = `\t\t22B07F951A680F5B00A75B9B /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tCODE_SIGN_STYLE = Automatic;
\t\t\t\tCURRENT_PROJECT_VERSION = 1;
\t\t\t\tDEVELOPMENT_TEAM = OTHERTEAM9;
\t\t\t\tMARKETING_VERSION = 0.9.0;
\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.bubai.app.widget;
\t\t\t};
\t\t\tname = Release;
\t\t};`;

    const projectDebugBlock = `\t\t83CBBA201A601CBA00E9B192 /* Debug */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tALWAYS_SEARCH_USER_PATHS = NO;
\t\t\t\tCLANG_ENABLE_MODULES = YES;
\t\t\t};
\t\t\tname = Debug;
\t\t};`;

    const projectReleaseBlock = `\t\t83CBBA211A601CBA00E9B192 /* Release */ = {
\t\t\tisa = XCBuildConfiguration;
\t\t\tbuildSettings = {
\t\t\t\tALWAYS_SEARCH_USER_PATHS = NO;
\t\t\t\tCLANG_ENABLE_MODULES = YES;
\t\t\t};
\t\t\tname = Release;
\t\t};`;

    const samplePbxproj = `// !$*UTF8*$!
{
\tarchiveVersion = 1;
\tclasses = {
\t};
\tobjectVersion = 54;
\tobjects = {

/* Begin PBXBuildFile section */
\t\t10DC113C779A3A34094E2514 /* libPods-Bubai.a in Frameworks */ = {isa = PBXBuildFile; fileRef = 9C9794DBA0A77F5ABA3E639F /* libPods-Bubai.a */; };
/* End PBXBuildFile section */

/* Begin PBXProject section */
\t\t83CBB9F71A601CBA00E9B192 /* Project object */ = {
\t\t\tisa = PBXProject;
\t\t\tbuildConfigurationList = 83CBB9FA1A601CBA00E9B192 /* Build configuration list for PBXProject "Bubai" */;
\t\t\tcompatibilityVersion = "Xcode 3.2";
\t\t\ttargets = (
\t\t\t\t13B07F861A680F5B00A75B9A /* Bubai */,
\t\t\t);
\t\t};
/* End PBXProject section */

/* Begin XCBuildConfiguration section */
${appDebugBlock}
${appReleaseBlock}
${otherTargetReleaseBlock}
${projectDebugBlock}
${projectReleaseBlock}
/* End XCBuildConfiguration section */

/* Begin XCConfigurationList section */
\t\t13B07F931A680F5B00A75B9A /* Build configuration list for PBXNativeTarget "Bubai" */ = {
\t\t\tisa = XCConfigurationList;
\t\t\tbuildConfigurations = (
\t\t\t\t13B07F941A680F5B00A75B9A /* Debug */,
\t\t\t\t13B07F951A680F5B00A75B9A /* Release */,
\t\t\t);
\t\t\tdefaultConfigurationIsVisible = 0;
\t\t\tdefaultConfigurationName = Release;
\t\t};
/* End XCConfigurationList section */
\t};
\trootObject = 83CBB9F71A601CBA00E9B192 /* Project object */;
}
`;

    function assertPatchedPbxproj(patchedOnce: string) {
      // Untouched configs must remain byte-for-byte identical
      expect(patchedOnce).toContain(appDebugBlock);
      expect(patchedOnce).toContain(otherTargetReleaseBlock);
      expect(patchedOnce).toContain(projectDebugBlock);
      expect(patchedOnce).toContain(projectReleaseBlock);

      // Extract the Debug block and explicitly assert it was NOT corrupted
      const debugStart = patchedOnce.indexOf('13B07F941A680F5B00A75B9A /* Debug */ = {');
      const targetStart = patchedOnce.indexOf('13B07F951A680F5B00A75B9A /* Release */ = {');
      const targetEnd = patchedOnce.indexOf('22B07F951A680F5B00A75B9B /* Release */ = {');
      expect(debugStart).toBeGreaterThan(-1);
      expect(targetStart).toBeGreaterThan(debugStart);
      expect(targetEnd).toBeGreaterThan(targetStart);

      const patchedDebugBlock = patchedOnce.slice(debugStart, targetStart);
      expect(patchedDebugBlock).toContain('CURRENT_PROJECT_VERSION = 1;');
      expect(patchedDebugBlock).toContain('MARKETING_VERSION = 0.9.0;');
      expect(patchedDebugBlock).not.toContain('PROVISIONING_PROFILE_SPECIFIER');
      expect(patchedDebugBlock).not.toContain('CODE_SIGN_STYLE = Manual');

      // Extract the target Release block and assert all 7 settings were written
      const patchedReleaseBlock = patchedOnce.slice(targetStart, targetEnd);
      expect(patchedReleaseBlock).toContain('DEVELOPMENT_TEAM = TEAM123456;');
      expect(patchedReleaseBlock).toContain('CODE_SIGN_STYLE = Manual;');
      expect(patchedReleaseBlock).toContain('CODE_SIGN_IDENTITY = "Apple Distribution";');
      expect(patchedReleaseBlock).toContain(
        '"CODE_SIGN_IDENTITY[sdk=iphoneos*]" = "Apple Distribution";',
      );
      expect(patchedReleaseBlock).toContain('PROVISIONING_PROFILE_SPECIFIER = "Bubai App Store";');
      expect(patchedReleaseBlock).toContain('MARKETING_VERSION = 1.0.0;');
      expect(patchedReleaseBlock).toContain('CURRENT_PROJECT_VERSION = 26;');
      expect(patchedReleaseBlock).toContain('PRODUCT_BUNDLE_IDENTIFIER = com.bubai.app;');
      expect(patchedReleaseBlock).toContain('INFOPLIST_FILE = Bubai/Info.plist;');
    }

    it('updates only the target Release config block in a realistic Xcode pbxproj and is idempotent', () => {
      const options = {
        version: '1.0.0',
        build: '26',
        teamId: 'TEAM123456',
        profileName: 'Bubai App Store',
      };

      const patchedOnce = patchPbxprojReleaseConfig(samplePbxproj, options);
      assertPatchedPbxproj(patchedOnce);

      // Repeated invocation must be strictly idempotent
      const patchedTwice = patchPbxprojReleaseConfig(patchedOnce, options);
      expect(patchedTwice).toBe(patchedOnce);
    });

    it('rejects outer objects = { container even when XCBuildConfiguration section comments are absent', () => {
      const options = {
        version: '1.0.0',
        build: '26',
        teamId: 'TEAM123456',
        profileName: 'Bubai App Store',
      };
      const noSectionComments = samplePbxproj
        .replace('/* Begin XCBuildConfiguration section */\n', '')
        .replace('/* End XCBuildConfiguration section */\n', '');

      const patchedOnce = patchPbxprojReleaseConfig(noSectionComments, options);
      assertPatchedPbxproj(patchedOnce);

      const patchedTwice = patchPbxprojReleaseConfig(patchedOnce, options);
      expect(patchedTwice).toBe(patchedOnce);
    });
  });

  describe('patchInfoPlist and stripApsEntitlement', () => {
    it('updates version, build, and ITSAppUsesNonExemptEncryption=<false/> while preserving other keys', () => {
      const inputPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDisplayName</key>
\t<string>Bubai</string>
\t<key>CFBundleIdentifier</key>
\t<string>com.bubai.app</string>
\t<key>CFBundleShortVersionString</key>
\t<string>0.9.0</string>
\t<key>CFBundleVersion</key>
\t<string>1</string>
</dict>
</plist>
`;

      const patchedOnce = patchInfoPlist(inputPlist, { version: '1.0.0', build: '26' });
      const parsed = parseXmlPlist(patchedOnce) as Record<string, unknown>;

      expect(parsed.CFBundleDisplayName).toBe('Bubai');
      expect(parsed.CFBundleIdentifier).toBe('com.bubai.app');
      expect(parsed.CFBundleShortVersionString).toBe('1.0.0');
      expect(parsed.CFBundleVersion).toBe('26');
      expect(parsed.ITSAppUsesNonExemptEncryption).toBe(false);
      expect(patchedOnce).toMatch(
        /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/,
      );

      // Idempotent when called again with the same values
      const patchedTwice = patchInfoPlist(patchedOnce, { version: '1.0.0', build: '26' });
      expect(patchedTwice).toBe(patchedOnce);
    });

    it('removes aps-environment while preserving other entitlements and stays idempotent when absent', () => {
      const inputEntitlements = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>aps-environment</key>
\t<string>production</string>
\t<key>com.apple.developer.associated-domains</key>
\t<array>
\t\t<string>applinks:bubai.app</string>
\t</array>
</dict>
</plist>
`;

      const strippedOnce = stripApsEntitlement(inputEntitlements);
      expect(strippedOnce).not.toContain('aps-environment');

      const parsed = parseXmlPlist(strippedOnce) as Record<string, unknown>;
      expect(parsed['aps-environment']).toBeUndefined();
      expect(parsed['com.apple.developer.associated-domains']).toEqual(['applinks:bubai.app']);

      // Idempotent when aps-environment is already absent
      const strippedTwice = stripApsEntitlement(strippedOnce);
      expect(strippedTwice).toBe(strippedOnce);
    });
  });

  describe('buildExportOptionsPlist', () => {
    it('outputs a valid manual App Store Connect ExportOptions.plist', () => {
      const xml = buildExportOptionsPlist({
        teamId: 'TEAM123456',
        profileName: 'Bubai App Store',
        bundleId: 'com.bubai.app',
      });

      expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
      expect(xml).toContain('<key>manageAppVersionAndBuildNumber</key>\n\t<false/>');

      const parsed = parseXmlPlist(xml) as Record<string, unknown>;
      expect(parsed.method).toBe('app-store-connect');
      expect(parsed.signingStyle).toBe('manual');
      expect(parsed.manageAppVersionAndBuildNumber).toBe(false);
      expect(parsed.teamID).toBe('TEAM123456');
      expect(parsed.provisioningProfiles).toEqual({
        'com.bubai.app': 'Bubai App Store',
      });
    });
  });

  describe('createAscJwt', () => {
    it('generates a valid 3-part ES256 JWT verifiable with the matching P-256 public key', () => {
      const { privateKeyPem, publicKey } = makeTestEcKeyPair();
      const nowSec = 1_770_000_000;
      const token = createAscJwt({
        keyId: 'TESTKEY001',
        issuerId: '11111111-2222-3333-4444-555555555555',
        privateKeyPem,
        nowSec,
        ttlSec: 900,
      });

      const parts = token.split('.');
      expect(parts).toHaveLength(3);

      const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
      const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
      const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));

      expect(header).toEqual({
        alg: 'ES256',
        kid: 'TESTKEY001',
        typ: 'JWT',
      });
      expect(payload).toEqual({
        iss: '11111111-2222-3333-4444-555555555555',
        iat: nowSec,
        exp: nowSec + 900,
        aud: 'appstoreconnect-v1',
      });

      const verified = crypto.verify(
        'sha256',
        Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8'),
        {
          key: publicKey,
          dsaEncoding: 'ieee-p1363',
        },
        Buffer.from(encodedSignature, 'base64url'),
      );
      expect(verified).toBe(true);
    });
  });

  describe('ascPublish', () => {
    it('polls PROCESSING -> VALID, assigns build to Bub AI Internal, and confirms IN_BETA_TESTING', async () => {
      const { privateKeyPem } = makeTestEcKeyPair();
      const creds = {
        keyId: 'TESTKEY001',
        issuerId: '11111111-2222-3333-4444-555555555555',
        privateKeyPem,
      };

      const appId = '6700000000';
      const buildId = 'build-uuid-26';
      const groupId = 'group-uuid-internal';
      let buildPollCount = 0;
      let addedToGroup = false;
      const recordedCalls: Array<{
        method: string;
        pathname: string;
        body: unknown;
        auth: string | undefined;
      }> = [];

      const fetchImpl = async (url: string, init: RequestInit = {}) => {
        const parsedUrl = new URL(url);
        const method = init.method ?? 'GET';
        const headers = (init.headers ?? {}) as Record<string, string>;
        const parsedBody =
          typeof init.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : undefined;

        recordedCalls.push({
          method,
          pathname: parsedUrl.pathname,
          body: parsedBody,
          auth: headers.Authorization,
        });

        if (method === 'GET' && parsedUrl.pathname === '/v1/builds') {
          buildPollCount += 1;
          const processingState = buildPollCount === 1 ? 'PROCESSING' : 'VALID';
          return makeMockResponse(200, {
            data: [
              {
                id: buildId,
                type: 'builds',
                attributes: {
                  version: '26',
                  processingState,
                  expired: false,
                  uploadedDate: '2026-12-08T06:00:00Z',
                },
                relationships: {
                  preReleaseVersion: {
                    data: { type: 'preReleaseVersions', id: 'pre-rel-1-0-0' },
                  },
                },
              },
            ],
            included: [
              {
                id: 'pre-rel-1-0-0',
                type: 'preReleaseVersions',
                attributes: {
                  platform: 'IOS',
                  version: '1.0.0',
                },
              },
            ],
          });
        }

        if (method === 'GET' && parsedUrl.pathname === `/v1/betaGroups/${groupId}`) {
          return makeMockResponse(200, {
            data: {
              id: groupId,
              type: 'betaGroups',
              attributes: {
                name: 'Bub AI Internal',
                isInternalGroup: true,
              },
            },
          });
        }

        if (
          method === 'GET' &&
          parsedUrl.pathname === `/v1/betaGroups/${groupId}/relationships/builds`
        ) {
          return makeMockResponse(200, {
            data: addedToGroup ? [{ type: 'builds', id: buildId }] : [],
          });
        }

        if (method === 'GET' && parsedUrl.pathname === `/v1/builds/${buildId}/buildBetaDetail`) {
          return makeMockResponse(200, {
            data: {
              id: buildId,
              type: 'buildBetaDetails',
              attributes: {
                internalBuildState: addedToGroup ? 'IN_BETA_TESTING' : 'READY_FOR_BETA_TESTING',
                externalBuildState: 'READY_FOR_BETA_SUBMISSION',
              },
            },
          });
        }

        if (
          method === 'POST' &&
          parsedUrl.pathname === `/v1/betaGroups/${groupId}/relationships/builds`
        ) {
          addedToGroup = true;
          return makeMockResponse(204);
        }

        throw new Error(`Unexpected mocked ASC request: ${method} ${url}`);
      };

      const summary = await ascPublish({
        creds,
        appId,
        version: '1.0.0',
        build: '26',
        groupId,
        groupName: 'Bub AI Internal',
        timeoutSec: 10,
        pollSec: 1,
        fetchImpl,
      });

      expect(buildPollCount).toBe(2);
      expect(summary).toMatchObject({
        ok: true,
        appId,
        version: '1.0.0',
        build: '26',
        buildId,
        processingState: 'VALID',
        expired: false,
        groupId,
        groupName: 'Bub AI Internal',
        isInternalGroup: true,
        addedToGroup: true,
        inGroup: true,
        internalBuildState: 'IN_BETA_TESTING',
      });

      const postCalls = recordedCalls.filter(
        (c) =>
          c.method === 'POST' && c.pathname === `/v1/betaGroups/${groupId}/relationships/builds`,
      );
      expect(postCalls).toHaveLength(1);
      expect(postCalls[0]?.body).toEqual({
        data: [{ type: 'builds', id: buildId }],
      });
      for (const call of recordedCalls) {
        expect(call.auth?.startsWith('Bearer ')).toBe(true);
      }
    });

    it('throws immediately when processingState is INVALID', async () => {
      const { privateKeyPem } = makeTestEcKeyPair();
      const creds = {
        keyId: 'TESTKEY001',
        issuerId: '11111111-2222-3333-4444-555555555555',
        privateKeyPem,
      };

      let callCount = 0;
      const fetchImpl = async () => {
        callCount += 1;
        return makeMockResponse(200, {
          data: [
            {
              id: 'build-invalid-26',
              type: 'builds',
              attributes: {
                version: '26',
                processingState: 'INVALID',
                expired: false,
              },
              relationships: {
                preReleaseVersion: {
                  data: { type: 'preReleaseVersions', id: 'pre-rel-1-0-0' },
                },
              },
            },
          ],
          included: [
            {
              id: 'pre-rel-1-0-0',
              type: 'preReleaseVersions',
              attributes: {
                platform: 'IOS',
                version: '1.0.0',
              },
            },
          ],
        });
      };

      await expect(
        ascPublish({
          creds,
          appId: '6700000000',
          version: '1.0.0',
          build: '26',
          groupId: 'group-uuid-internal',
          groupName: 'Bub AI Internal',
          timeoutSec: 10,
          pollSec: 1,
          fetchImpl,
        }),
      ).rejects.toThrow(/INVALID/);

      expect(callCount).toBe(1);
    });
  });
});
