# Sulco · estante de vinil

Web app para catalogar seus LPs e levar a coleção para o Spotify. Funciona no iPhone como app (Safari › Compartilhar › Adicionar à Tela de Início).

## O que faz
- **Estante**: grade ou lista com capas, busca, filtros por gênero, Coleção / Desejos, ordenação por artista, título, ano ou recentes.
- **Adicionar disco**: busca pelo nome (MusicBrainz, e Spotify quando conectado), pelo número do código de barras, ou manual. Dá para tirar foto da capa.
- **Ficha do disco**: ano, gênero, selo, nº de catálogo, estado (M a F/P), notas, lista de desejos ("Comprei!" move para a coleção).
- **Spotify**:
  - procura cada LP automaticamente e marca ♫ quando encontra; quando há dúvida, marca ? e você escolhe a versão certa;
  - cria e atualiza playlists privadas: "Sulco · Minha coleção de vinil" e, se quiser, uma por gênero e uma por década; álbuns completos ou N faixas por disco;
  - salva os álbuns na sua Biblioteca do Spotify.
- **Mais**: estatísticas, backup em JSON (exportar e importar) e planilha CSV.

Os dados ficam só no aparelho (IndexedDB). Faça backup de vez em quando.

## Publicar (precisa de https)
O Spotify só aceita login em endereço https. Qualquer hospedagem estática serve (GitHub Pages, Netlify, Cloudflare Pages). Basta subir esta pasta inteira.

## Conectar o Spotify (uma vez)
1. Abra https://developer.spotify.com/dashboard com sua conta Premium (exigência do Spotify desde fev/2026 para apps pessoais).
2. **Create app** → em *Redirect URIs* cole o endereço do app exatamente como aparece na tela Spotify do Sulco (ex.: `https://seu-usuario.github.io/sulco/`). Marque **Web API**.
3. Copie o **Client ID** e cole na aba Spotify do Sulco → **Entrar com Spotify**.

Limites do nível pessoal do Spotify: até 5 contas autorizadas por app, e cada pessoa extra precisa ser adicionada em *User Management* no painel.

## Testar no computador
`python3 -m http.server 8765` dentro desta pasta e abra `http://127.0.0.1:8765/` (para o login do Spotify local, cadastre também `http://127.0.0.1:8765/` como Redirect URI).
