# 야르포섭 전용 런처 (Yarposeop Dedicated Launcher)

`Yarposeop_Launcher_Product_and_Technical_Plan.pdf` 기획 및 기술 아키텍처를 그대로 구현한 **야르포섭 (`yar.mcv.kr`)** 전용 Minecraft Java / NeoForge 데스크톱 런처, 릴리즈 서비스, 운영자 배포/롤백 CLI입니다.

## 아키텍처 구성

- **기반 파운데이션**: [Helios Launcher](https://github.com/dscalzi/HeliosLauncher) (`v2.2.1`, commit `86e4316b`) + `helios-core` Microsoft OAuth + `electron-updater` + `electron-builder` (Windows x64 NSIS)
- **고정 런타임 환경**:
  - 서버 주소: `yar.mcv.kr` (`25565`)
  - Minecraft: `1.21.11`
  - NeoForge: `21.11.48` (공식 인스톨러 기반 전용 `NeoForgeAdapter`)
  - Java Runtime: `Java 21 (64-bit)` (자동 감지 + 미설치 시 Adoptium Temurin 21 JRE 자동 설치)
  - 초기 모드팩 릴리즈 (`1.0.0`): `C:\Users\chae\Desktop\inclusionmodpack` 18종 클라이언트 모드 + `mincrafttechserver/config` 클라이언트 공용 설정 24종 (서버 전용 파일 자동 제외)

```
yarluncher/
├─ launcher/           # Electron 데스크톱 런처 (Helios 기반 + NeoForge 어댑터 + 동기화/복구 + UI)
├─ release-service/    # Node.js Release Service (Manifest API, News/Status API, Versioned File Storage)
├─ tools/              # 운영자 릴리즈 빌드 / 스테이블 승격 / 긴급 롤백 / 점검 모드 / 정적 CDN 내보내기 CLI
├─ shared/             # 암호화(Ed25519/SHA-256), 경로 안전성, 스키마 검증, Minecraft SLP 핑 공용 모듈
└─ tests/              # 통합 및 인수 테스트 스위트
```

## 클라이언트 격리 런타임 경로

표준 `%APPDATA%\.minecraft`와 완전히 분리되어 타 런처 및 기존 설치를 보호합니다.

```
%LOCALAPPDATA%\YarposeopLauncher\
├─ launcher\            # 설정, 로그, 자동 설치 Java 21 런타임
├─ instances\
│  └─ yarposeop\        # 야르포섭 전용 격리 인스턴스 (versions, libraries, assets, mods, config, saves...)
└─ cache\               # 임시 다운로드, 서명된 매니페스트 캐시, NeoForge 공식 인스톨러
```

## 빠른 실행 (로컬 테스트)

```powershell
# 1. Release Service 실행 (기본 포트 8787)
npm run server:start

# 2. 새 터미널에서 야르포섭 런처 실행
npm run launcher:start

# 3. 통합 테스트 실행 (NeoForge 공식 인스톨러 검증 포함)
npm test

# 4. Windows x64 NSIS 설치 파일 빌드 (launcher/dist/Yarposeop-Launcher-Setup-1.0.0-x64.exe)
npm run launcher:dist:win
```

## 운영자 릴리즈 / 롤백 / 점검 워크플로

모드 패치 후 `C:\Users\chae\Desktop\inclusionmodpack`가 갱신되면 아래 순서로 새 불변 릴리즈를 발행합니다.

```powershell
# 1) 새 불변 릴리즈 빌드 + SHA-256 해시 + Ed25519 서명
node tools/release-build.js --release 1.0.1 --base-url https://launcher.yar.mcv.kr

# 2) 스테이블 채널 원자적 승격 (이전 정상 버전은 롤백용으로 자동 보존)
node tools/release-promote.js --release 1.0.1 --base-url https://launcher.yar.mcv.kr

# 3) 긴급 롤백 (이전 정상 버전으로 즉시 복원 + 공지 자동 등록)
node tools/release-rollback.js --reason "특정 모드 충돌로 이전 안정 빌드로 복원합니다."

# 4) 점검 모드 전환
node tools/release-maintenance.js --on --title "정기 점검" --message "14:00~15:00 서버 업데이트 점검 중입니다."
node tools/release-maintenance.js --off

# 5) 정적 CDN(Cloudflare R2 / Google Cloud Storage / GitHub Pages)용 HTTPS 번들 내보내기
node tools/release-export-cdn.js --cdn-url https://cdn.yar.mcv.kr --out ./cdn-export
```

## 보안 참고 사항

- `release-service/keys/release-private.pem`은 **운영자 전용 서명 개인키**이며 `.gitignore`에 포함되어 런처 패키지에 절대 포함되지 않습니다.
- 런처에는 공개 검증키(`launcher/app/assets/js/yarposeop/public-key.js`)만 내장되며, 서명이 변조되었거나 SHA-256이 불일치하거나 경로 탈출(`..`)/실행 파일(`.exe`, `.bat` 등)이 포함된 매니페스트는 즉시 차단됩니다.
- Microsoft 로그인은 공식 OAuth 창을 통해 진행되며 비밀번호를 수집·저장하지 않습니다.
- 진단 번들(`지원 > 로그 내보내기`)은 토큰·JWT·비밀번호를 자동 마스킹하며 사용자가 직접 저장할 때만 생성됩니다(자동 업로드 없음).
