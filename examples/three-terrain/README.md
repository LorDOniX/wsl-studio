# three-terrain (ukázka pro WSL Studio)

Samostatný Vite + TypeScript + Three.js projekt pro ověření náhledu a HMR ve WSL Studio. Není součástí IDE ani jeho závislostí.

```bash
cd examples/three-terrain
npm install
npm run dev        # http://localhost:5174 (--strictPort)
```

Ve WSL Studio: přidej projekt `wsl-studio/examples/three-terrain` (leží v kořeni `~/projekty`), v ▶ spusť skript `dev`
a v konfiguraci úlohy nastav **port náhledu 5174** (nebo klikni „Použít pro náhled“ u adresy, kterou Vite vypíše).
Úprava `src/terrain.ts` (např. barvy v `COLORS` nebo `height` v `main.ts`) se po uložení projeví v náhledu přes HMR.

## Bridge statistik

`src/wsl-studio-bridge.ts` je dobrovolný adaptér: po zprávě `init` z rodičovského okna posílá IDE skutečné hodnoty
z `renderer.info` (trojúhelníky, draw calls, geometrie, textury) a změřené FPS. IDE je přijímá jen z originu náhledu
a z okna svého iframe; příkazy kamery (`reset`, `fit`, `top`, `front`) bridge přijímá jen z originu, který poslal `init`.
Bez WSL Studio (aplikace mimo iframe) bridge nic nedělá.
