# Limiti di utilizzo

Un pannello per **Antigravity IDE** su Windows che mostra quanta quota hai già usato con **Claude Code**, **Codex** e **Gemini**, e quando si azzera.

![Il pannello con dati di esempio](docs/pannello.png)

Si trova in fondo alla barra laterale Explorer. Una versione breve sta nella barra di stato, in basso a sinistra: `Claude 34% · Codex 72% · Gemini 93%`. Le barre diventano gialle dal 70% e rosse dal 90%.

## Installazione

Servono Windows, Antigravity IDE e l'estensione Claude Code. Codex è facoltativo.

1. Scarica il repository e, se è uno ZIP, scegli **Estrai tutto**.
2. Apri PowerShell nella cartella estratta ed esegui:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\installa.ps1
   ```

3. In Antigravity premi **Ctrl + Maiusc + P** e scegli **Developer: Reload Window**.

La quota di Claude compare dopo la sua prima risposta.

## Da dove vengono i dati

| Servizio | Fonte |
| --- | --- |
| Claude | Un mod di Claude Code salva i limiti in `%USERPROFILE%\.claude\usage-limits.json` a ogni risposta |
| Codex | I log delle sessioni in `%USERPROFILE%\.codex\sessions` |
| Gemini | Il servizio locale di Antigravity, su `127.0.0.1` |

Il pannello legge solo dati già presenti sul PC e non li invia a nessuno. Per Gemini usa il codice di accesso che Antigravity salva sul disco, senza copiarlo né mostrarlo.

## Se manca qualcosa

- **Claude mostra solo il limite settimanale.** Quello di 5 ore compare quando Claude Code lo comunica, di solito dopo la prima risposta.
- **Codex è senza dati.** Usalo almeno una volta: i limiti arrivano con la prima risposta.
- **Gemini è senza dati.** Aspetta circa un minuto dopo l'avvio di Antigravity.

Il pannello dipende da formati interni dei tre programmi, quindi un loro aggiornamento può richiedere modifiche.

## Contenuto

- `installa.ps1`: installa tutto;
- `estensione/`: il pannello e la voce nella barra di stato;
- `mod-claude/`: il mod che salva i limiti di Claude. Aggiunge anche il comando `/limiti` in Claude Code.

## Disinstallazione

Rimuovi l'estensione «Limiti di utilizzo» da Antigravity e il plugin `usage-limits` da Claude Code.

## Altri progetti

Video e novità su TikTok: [@sono.pico](https://www.tiktok.com/@sono.pico). Se il pannello ti è utile, lascia una stella ⭐ e segui [sono-pico](https://github.com/sono-pico) su GitHub.

## Note

Progetto personale, non affiliato ad Anthropic, OpenAI o Google. I nomi dei prodotti appartengono ai rispettivi proprietari.
