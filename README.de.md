[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh-CN.md) | **Deutsch** | [繁體中文](README.zh-TW.md) | [한국어](README.ko.md) | [Français](README.fr.md) | [Español (Latinoamérica)](README.es.md) | [Português (Brasil)](README.pt-BR.md) | [Русский](README.ru.md) | [Українська](README.uk.md)

# Folder Zones

Sortiere ganze Ordner, einzelne Notizen und andere Dateien wie PDFs und Bilder durch Ziehen in fünf Zonen, ohne deine Dateien zu verschieben.

Ziehe Ordner in Zonen. Deine Dateien bleiben, wo sie sind.

![Ziehe Ordner in Zonen. Deine Dateien bleiben, wo sie sind.](assets/sort.gif)

Öffne einen Ordner, lege deine eigene Reihenfolge fest und verweise aus einem Projekt auf eine Ressource.

![Öffne einen Ordner, lege deine eigene Reihenfolge fest und verweise aus einem Projekt auf eine Ressource.](assets/open.gif)

Archiviere, was abgeschlossen ist. Archivierte Notizen sind schreibgeschützt, und du kannst sie jederzeit wieder herausnehmen.

![Archiviere, was abgeschlossen ist. Archivierte Notizen sind schreibgeschützt, und du kannst sie jederzeit wieder herausnehmen.](assets/archive.gif)

> Stand: 0.1.1, noch nicht auf Smartphones oder mit echten Synchronisationsdiensten erprobt. Erstelle zuerst ein Backup deines Vaults. Siehe [CHANGELOG.md](CHANGELOG.md).

## Die Zonen

| Zone | Was dort hineingehört |
|---|---|
| **Projects** | Vorhaben mit einem Ziel und einer Frist. Beides ist erforderlich. |
| **Areas** | Dinge, um die du dich ohne Enddatum kümmerst. |
| **Resources** | Nützliches Material und Themen, die dich interessieren, auch solche, die du oft verwendest. |
| **Archives** | Abgeschlossenes oder nicht mehr Aktives. |
| **Unsorted** | Alles, was du noch nicht einsortiert hast. |

Die Farben folgen dieser Rangfolge: Projects fällt am meisten auf, Archives am wenigsten. Unsorted ist nur farbig, solange dort etwas wartet. Die Farbe jeder Zone kannst du in den Einstellungen wählen.

## Funktionen

- **Startseite, Symbole und ein Baum.** Die Startseite zeigt die fünf Zonen, mit Unterordnern als Zweigen unter ihrem Ordner. Öffnest du eine Zone oder einen Ordner, erscheint der Inhalt in der rechten Seitenleiste als Symbole oder Liste, darunter die Details zu deiner Auswahl (halte Cmd/Strg gedrückt, um stattdessen im Hauptbereich zu öffnen). Oder du durchsuchst alles in einem Baum in der Seitenleiste. Die Startseite kann auch der Startbildschirm von Obsidian sein, und der Baum kann beim Start an die Stelle der Dateiliste treten.
- **Ziehen und Ablegen.** Ziehe Elemente zwischen Zonen, Ordnern und Ansichten oder nutze das Menü, die Tastatur oder Befehle. Du kannst auch eine ganze Tag- oder Monatsgruppe ziehen oder Dateien und Ordner aus der Dateiliste von Obsidian. Auf der Startseite, in der rechten Seitenleiste und im Baum bringst du Elemente durch Ziehen in deine eigene Reihenfolge. Ziehst du die Überschrift einer Zone auf eine andere, tauschen die beiden den Platz.
- **Auswählen, Kopieren und Einfügen.** Ziehe von einer leeren Stelle aus einen Rahmen auf, um mehrere Elemente auszuwählen. Kopieren, Ausschneiden und Einfügen funktionieren über das Kontextmenü und mit Cmd/Strg+C, X und V.
- **Tags.** Klicke mit der rechten Maustaste auf eine Notiz, um einen Tag hinzuzufügen, oder auf einen Ordner, um allen Notizen darin einen Tag hinzuzufügen.
- **Erinnerungen.** Folder Zones meldet sich, wenn die Frist eines Projekts näher rückt, am Tag selbst und kurz nach Ablauf. Über das Kontextmenü kannst du auch eine eigene Erinnerung mit Datum, Uhrzeit und Notiz setzen. Ein Unterordner kann in jeder Zone außer Archives eine eigene Frist und eigene Erinnerungen haben, unabhängig vom Hauptordner.
- **Dateien bleiben, wo sie sind.** Wenn du etwas zwischen Zonen verschiebst, ändert sich der Eintrag, nicht der Ort. Dateien werden nur verschoben, wenn du sie in einen Ordner ziehst oder aus einem herausnimmst. Obsidian aktualisiert dann die Links nach deinen Einstellungen.
- **Referenzen.** Kopiere eine Ressource in ein Projekt (halte beim Ziehen Option auf dem Mac oder sonst Strg gedrückt), um auf sie zu verweisen, ohne sie zu duplizieren. Bearbeitest du eine Ressource, die an mehreren Stellen verwendet wird, wählst du zwischen einer eigenen Kopie und der Änderung der gemeinsamen Ressource. Änderungen in einer Kopie lassen sich für das Original vorschlagen.
- **Archive, die sich nicht ändern.** Beim Archivieren werden die Notizen, ihre Anhänge und die jeweilige Version jeder Notiz gespeichert, auf die sie verweisen. Archivierte Notizen können in Obsidian nicht bearbeitet werden. Ändert ein anderes Programm eine davon, wirst du darauf hingewiesen und kannst sie wiederherstellen. Du kannst jederzeit etwas aus Archives herausnehmen, und die archivierte Version bleibt erhalten.
- **Durchsicht.** Listet Projekte auf, in denen sich nichts mehr tut, Projekte ohne Ziel und Dinge, die nicht mehr verwendet werden. Nichts ändert sich von selbst.
- **Suche** in Namen und Text, auch auf Japanisch, mit Filtern wie `in:archive`.
- **Papierkorb.** Was du wegwirfst, bleibt an seinem Ort, bis du es endgültig löschst.
- **Rückgängig** für fast jede Aktion. Endgültiges Löschen kann nicht rückgängig gemacht werden.
- **Mehrere Geräte.** Jedes Gerät schreibt nur sein eigenes Protokoll. So gibt es keine gemeinsame Datei, bei der dein Synchronisationsdienst in Konflikte geraten könnte.
- **Jederzeit aussteigen.** Exportiere alles nach Zonen in gewöhnliche Ordner oder entferne alle Eigenschaften der Erweiterung aus deinen Notizen.

Die Oberfläche richtet sich nach der Sprache von Obsidian: Englisch, Japanisch, Chinesisch (vereinfacht und traditionell), Deutsch, Koreanisch, Französisch, Spanisch (Lateinamerika), Portugiesisch (Brasilien), Russisch und Ukrainisch. Bei anderen Sprachen erscheint Englisch, und die Namen der Zonen sind überall gleich. Die Übersetzungen außer Englisch und Japanisch wurden noch nicht von Muttersprachlern geprüft. Korrekturen sind willkommen.

## Wo die Daten liegen

- **In deinen Notizen:** Eigenschaften, deren Namen mit `folderzones_` beginnen. Nur zwei andere werden je geändert: `aliases`, wenn der Titel vom Dateinamen abweicht, und `tags`, wenn du Tags hinzufügst oder entfernst.
- **Andere Dateien (PDFs, Bilder, Canvas-Dateien und so weiter):** In sie wird nichts geschrieben. Ihre Zone und ihr Ort stehen im Aktionsprotokoll.
- **In deinem Vault:** ein Ordner `_folder-zones` mit dem Aktionsprotokoll und den gespeicherten Versionen. **Lösche ihn nicht**: Dort liegen die archivierten Versionen. Schalte bei Obsidian Sync *Alle anderen Dateien synchronisieren* ein. Du kannst `_folder-zones/` zu *Ignorierte Dateien* hinzufügen, damit der Ordner nicht in der Suche erscheint.
- **Auf diesem Gerät, außerhalb des Vaults:** die Gerätekennung im lokalen Speicher sowie der Suchindex und der Nutzungsverlauf in IndexedDB.
- **Zwischenablage:** wird nur beschrieben, wenn du Elemente oder Links kopierst.
- **Netzwerk:** keines. Die Erweiterung sendet nirgendwohin etwas, und es gibt keine Telemetrie.

Durch die Installation der Erweiterung wird nichts in deinen Vault geschrieben, bis du etwas einsortierst oder die Einrichtung ausführst.

## Einschränkungen

- Erinnerungen erscheinen nur, während Obsidian läuft. Verpasste erscheinen, wenn du es das nächste Mal öffnest. Auf Smartphones erscheinen sie nur innerhalb von Obsidian.
- Archivierte Notizen sind nur innerhalb von Obsidian geschützt. Andere Apps können die Dateien weiterhin ändern. Die Erweiterung erkennt das und bietet an, sie wiederherzustellen.
- Endgültiges Löschen erreicht weder Backups noch den Verlauf deines Synchronisationsdienstes noch Geräte, die nicht synchronisiert wurden.
- Eine Notiz, deren Eigenschaften (YAML) nicht lesbar sind, kann erst einsortiert oder archiviert werden, wenn du sie korrigiert hast. So geht nichts darin verloren.
- Andere Dateien als Notizen können keine Tags haben, und Dateien über 200 MB können nicht einzeln archiviert werden. Wenn du eine solche Datei außerhalb von Obsidian umbenennst und eine andere Datei dieselbe Größe und Zeit hat, kann die Erweiterung sie nicht unterscheiden und bittet dich, das zu prüfen.

## Installation

Lade die Dateien aus der [neuesten Version](https://github.com/matthew-pot/obsidian-folder-zones/releases/latest) herunter. Kopiere `main.js`, `manifest.json` und `styles.css` nach `.obsidian/plugins/folder-zones/` und schalte die Erweiterung ein. Der Baum erscheint als Tab in der linken Seitenleiste, neben der Dateiliste. Wenn du ihn schließt, holt ihn der Befehl **Baum öffnen** zurück.

## Entwicklung

```
npm ci
npm test
npm run build
npm run perf
```

## Lizenz

[MIT](LICENSE). Enthaltene Bibliotheken: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

PARA ist eine in den USA eingetragene Marke von Forte Labs, LLC. Diese Erweiterung ist ein unabhängiges Projekt, das weder mit Forte Labs verbunden ist noch von Forte Labs unterstützt wird.
