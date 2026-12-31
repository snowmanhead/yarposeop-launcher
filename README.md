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

## 운영자 모드팩 업데이트 / 롤백 방법 (GitHub)

모드 패치 후 `C:\Users\chae\Desktop\inclusionmodpack`가 갱신되면 아래 3줄로 전 플레이어에게 자동 배포됩니다.

```powershell
# 1) 새 버전 모드팩 빌드 + 서명 + GitHub Release 업로드
node tools/release-publish-github.js --repo snowmanhead/yarposeop-launcher --release 1.0.1

# 2) 갱신된 서명 메타데이터(distribution/)를 GitHub main 브랜치에 푸시
git add distribution
git commit -m "Release modpack v1.0.1"
git push origin main
```

### 긴급 롤백 (이전 정상 버전으로 즉시 복원)

```powershell
node tools/release-rollback-github.js --push --reason "모드 호환성 문제로 이전 안정 빌드로 복원합니다."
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
