# 야르포섭 전용 런처 (Yarposeop Dedicated Launcher)

`Yarposeop_Launcher_Product_and_Technical_Plan.pdf` 기획 및 기술 아키텍처를 그대로 구현한 **야르포섭 (`yar.mcv.kr`)** 전용 Minecraft Java / NeoForge 데스크톱 런처입니다.
**GitHub Releases + GitHub 저장소 정적 HTTPS 배포**를 사용하여 **Google Cloud 추가 비용 없이 ($0)** 모드팩 설치·증분 업데이트·무결성 복구·롤백이 즉시 동작합니다.

## 기본 배포 엔드포인트 (GitHub 기반, $0 호스팅)

- **GitHub 저장소**: https://github.com/snowmanhead/yarposeop-launcher
- **런처 기본 배포 URL**: `https://raw.githubusercontent.com/snowmanhead/yarposeop-launcher/main/distribution`
- **모드 JAR 파일 호스팅**: GitHub Releases (`modpack-v<버전>`, 파일당 최대 2GB 무료 HTTPS CDN — 322MB Cobblemon JAR 포함)
- **클라이언트 설정·매니페스트·공지·점검**: `distribution/` 폴더 (Ed25519 서명 + `.gitattributes` 바이너리 바이트 보존)
- **실시간 서버 상태**: 런처 내장 Minecraft SLP 핑으로 `yar.mcv.kr:25565` 직접 조회
- **공식 Discord**: https://discord.gg/wtY4zmB8yG

## 고정 런타임 환경

- 서버 주소: `yar.mcv.kr` (`25565`)
- Minecraft: `1.21.11`
- NeoForge: `21.11.48` (공식 인스톨러 기반 전용 `NeoForgeAdapter`)
- Java Runtime: `Java 21 (64-bit)` (자동 감지 + 미설치 시 Adoptium Temurin 21 JRE 자동 설치)
- 격리 설치 경로: `%LOCALAPPDATA%\YarposeopLauncher\instances\yarposeop` (표준 `.minecraft` 미사용)

## 격리 인스턴스 분리 (운영 / 디버그)

런처 홈 우측 상단의 **`운영` / `디버그`** 탭으로 두 독립 인스턴스를 전환할 수 있습니다. 모드·설정·세이브·로그가 완전히 분리됩니다.

| 프로필 | 채널 포인터 | 기본 접속 서버 | 로컬 인스턴스 경로 |
|---|---|---|---|
| **운영 (`prod`)** | `distribution/channels/stable.json` | `yar.mcv.kr:25565` | `%LOCALAPPDATA%\YarposeopLauncher\instances\yarposeop` |
| **디버그 (`debug`)** | `distribution/channels/debug.json` | `localhost:25565` (설정에서 변경 가능) | `%LOCALAPPDATA%\YarposeopLauncher\instances\yarposeop-debug` |

## 운영자 모드팩 업데이트 / 디버그 검증 / 승격 / 롤백 (GitHub)

```powershell
# 1) 먼저 디버그 채널에만 테스트 빌드 배포 (운영 플레이어 영향 없음)
node tools/release-publish-github.js --repo snowmanhead/yarposeop-launcher --channel debug --release 1.0.2
git add distribution
git commit -m "Publish debug modpack v1.0.2"
git push origin main

# 2) 야르런처에서 '디버그' 인스턴스로 테스트 완료 후 운영(stable) 채널로 승격
node tools/release-promote-github.js --channel stable --release 1.0.2 --push

# (또는 운영 채널에 바로 배포)
node tools/release-publish-github.js --repo snowmanhead/yarposeop-launcher --channel stable --release 1.0.2
git add distribution
git commit -m "Release modpack v1.0.2"
git push origin main

# 3) 채널별 긴급 롤백 (stable 또는 debug)
node tools/release-rollback-github.js --channel stable --push --reason "이전 안정 빌드로 복원합니다."
```

### 점검 모드 전환

`distribution/maintenance.json`의 `"active": true` 및 안내 문구를 수정한 뒤 `git push origin main` 하면 모든 플레이어 런처에 점검 배너가 표시되고 플레이 버튼이 자동으로 잠깁니다.

## 로컬 개발 & 빌드

```powershell
# 런처 개발 실행 (별도 서버 실행 없이 GitHub에서 직접 가져와 동작)
npm run launcher:start

# 통합 테스트 실행
npm test

# Windows x64 실행 파일 빌드 (launcher/dist/Yarposeop-Launcher-Setup-1.0.0-x64.exe)
npm run launcher:dist:win
```
