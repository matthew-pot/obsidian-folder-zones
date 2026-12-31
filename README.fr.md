[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh-CN.md) | [Deutsch](README.de.md) | [繁體中文](README.zh-TW.md) | [한국어](README.ko.md) | **Français** | [Español (Latinoamérica)](README.es.md) | [Português (Brasil)](README.pt-BR.md) | [Русский](README.ru.md) | [Українська](README.uk.md)

# Folder Zones

Classez des dossiers entiers, des notes seules et d’autres fichiers, comme des PDF et des images, dans cinq zones, par glisser-déposer et sans déplacer vos fichiers.

Faites glisser des dossiers dans les zones. Vos fichiers restent où ils sont.

![Faites glisser des dossiers dans les zones. Vos fichiers restent où ils sont.](assets/sort.gif)

Ouvrez un dossier, rangez les éléments dans l’ordre voulu et faites référence à une ressource depuis un projet.

![Ouvrez un dossier, rangez les éléments dans l’ordre voulu et faites référence à une ressource depuis un projet.](assets/open.gif)

Archivez ce qui est terminé. Les notes archivées sont en lecture seule, et vous pouvez les ressortir à tout moment.

![Archivez ce qui est terminé. Les notes archivées sont en lecture seule, et vous pouvez les ressortir à tout moment.](assets/archive.gif)

> État : 0.1.1, pas encore essayé sur téléphone ni avec de vrais services de synchronisation. Sauvegardez d’abord votre coffre. Voir [CHANGELOG.md](CHANGELOG.md).

## Les zones

| Zone | Ce qu’on y met |
|---|---|
| **Projects** | Les travaux qui ont un objectif et une échéance. Les deux sont obligatoires. |
| **Areas** | Ce dont vous vous occupez sans date de fin. |
| **Resources** | Les références utiles et les centres d’intérêt, y compris ce que vous utilisez souvent. |
| **Archives** | Les travaux terminés ou inactifs. |
| **Unsorted** | Tout ce que vous n’avez pas encore classé. |

Les couleurs suivent cette priorité : Projects ressort le plus, Archives le moins. Unsorted n’est coloré que si quelque chose y attend. Vous pouvez choisir la couleur de chaque zone dans les paramètres.

## Fonctions

- **Accueil, icônes et arborescence.** L’accueil montre les cinq zones, avec les sous-dossiers en branches sous leur dossier. Ouvrez une zone ou un dossier : son contenu apparaît dans la barre latérale droite, en icônes ou en liste, au-dessus des détails de ce que vous sélectionnez (maintenez Cmd/Ctrl pour l’ouvrir plutôt dans la zone principale). Vous pouvez aussi tout parcourir dans une arborescence de la barre latérale. L’accueil peut aussi servir d’écran de démarrage d’Obsidian, et l’arborescence peut remplacer la liste des fichiers au démarrage.
- **Glisser-déposer.** Faites glisser les éléments entre les zones, les dossiers et les vues, ou utilisez le menu, le clavier ou les commandes. Vous pouvez aussi faire glisser tout un groupe de mot-clé ou de mois, ou des fichiers et dossiers depuis la liste des fichiers d’Obsidian. Faites glisser les éléments sur l’écran d’accueil, dans la barre latérale droite ou dans l’arborescence pour les ranger dans l’ordre voulu, ou faites glisser le titre d’une zone sur un autre pour permuter les deux.
- **Sélectionner, copier et coller.** Tracez un cadre depuis un espace vide pour sélectionner plusieurs éléments. Copier, couper et coller fonctionnent depuis le menu du clic droit et avec Cmd/Ctrl+C, X et V.
- **Mots-clés.** Faites un clic droit sur une note pour lui ajouter un mot-clé, ou sur un dossier pour en ajouter un à toutes ses notes.
- **Rappels.** Folder Zones vous avertit quand l’échéance d’un projet approche, le jour même et juste après son passage. Depuis le menu du clic droit, vous pouvez aussi créer votre propre rappel avec une date, une heure et un commentaire. Dans toutes les zones sauf Archives, un sous-dossier peut avoir sa propre échéance et ses propres rappels, indépendants du dossier principal.
- **Les fichiers restent où ils sont.** Déplacer un élément d’une zone à l’autre change son enregistrement, pas son emplacement. Les fichiers ne sont déplacés que si vous les déposez dans un dossier ou les en sortez ; Obsidian met alors les liens à jour selon vos paramètres.
- **Références.** Copiez une ressource dans un projet (en maintenant Option sur Mac ou Ctrl ailleurs pendant le glissement) pour y faire référence sans la dupliquer. Si vous modifiez une ressource utilisée à plusieurs endroits, vous choisissez entre une copie séparée et la modification de la ressource partagée. Les modifications d’une copie peuvent être proposées à l’original.
- **Des archives qui ne changent pas.** L’archivage enregistre les notes, leurs pièces jointes et la version de chaque note à laquelle elles font référence. Les notes archivées ne peuvent pas être modifiées dans Obsidian ; si un autre programme en modifie une, vous êtes averti et pouvez la restaurer. Vous pouvez sortir un élément d’Archives à tout moment, et la version archivée est conservée.
- **À revoir.** Liste les projets en sommeil, les projets sans objectif et ce qui n’est plus utilisé. Rien ne change tout seul.
- **Recherche** dans les noms et le texte, y compris en japonais, avec des filtres comme `in:archive`.
- **Corbeille.** Ce que vous jetez reste en place jusqu’à ce que vous le supprimiez définitivement.
- **Annulation** de presque toutes les opérations. La suppression définitive est irréversible.
- **Plusieurs appareils.** Chaque appareil n’écrit que dans son propre journal : votre service de synchronisation n’a donc aucun fichier partagé susceptible de créer un conflit.
- **Partez quand vous voulez.** Exportez tout dans des dossiers ordinaires par zone, ou supprimez toutes les clés du module de vos notes.

L’interface suit la langue d’Obsidian : anglais, japonais, chinois (simplifié et traditionnel), allemand, coréen, français, espagnol (Amérique latine), portugais (Brésil), russe et ukrainien. Pour les autres langues, elle est en anglais, et les noms des zones sont les mêmes partout. Les traductions autres que l’anglais et le japonais n’ont pas encore été vérifiées par des locuteurs natifs ; les corrections sont les bienvenues.

## Où sont conservées les données

- **Dans vos notes :** des propriétés dont le nom commence par `folderzones_`. Seules deux autres sont parfois modifiées : `aliases` quand le titre diffère du nom du fichier, et `tags` quand vous ajoutez ou retirez des mots-clés.
- **Autres fichiers (PDF, images, canevas, etc.) :** rien n’y est écrit. Leur zone et leur emplacement sont conservés dans le journal des opérations.
- **Dans votre coffre :** un dossier `_folder-zones` avec le journal des opérations et les versions enregistrées. **Ne le supprimez pas** : les versions archivées s’y trouvent. Avec Obsidian Sync, activez la synchronisation de *tous les autres types* de fichiers. Vous pouvez ajouter `_folder-zones/` aux *Fichiers exclus* pour l’écarter de la recherche.
- **Sur cet appareil, hors du coffre :** l’identifiant de l’appareil dans le stockage local, ainsi que l’index de recherche et l’historique d’utilisation dans IndexedDB.
- **Presse-papiers :** utilisé en écriture uniquement quand vous copiez des éléments ou des liens.
- **Réseau :** aucun accès. Le module n’envoie rien nulle part, et il n’y a pas de télémétrie.

L’installation du module n’écrit rien dans votre coffre tant que vous n’avez rien classé ni lancé la configuration.

## Limites

- Les rappels n’apparaissent que lorsqu’Obsidian est ouvert ; ceux qui ont été manqués apparaissent à la prochaine ouverture. Sur téléphone, ils n’apparaissent que dans Obsidian.
- Les notes archivées ne sont protégées que dans Obsidian. D’autres applications peuvent toujours modifier les fichiers ; le module le détecte et propose de les restaurer.
- La suppression définitive n’atteint pas les sauvegardes, l’historique de votre service de synchronisation ni les appareils non synchronisés.
- Une note dont les propriétés (YAML) sont illisibles ne peut être ni classée ni archivée tant que vous ne les avez pas corrigées, afin que rien n’y soit perdu.
- Les fichiers autres que les notes ne peuvent pas avoir de mots-clés, et les fichiers de plus de 200 Mo ne peuvent pas être archivés seuls. Si vous renommez un tel fichier hors d’Obsidian et qu’un autre fichier a la même taille et la même date, le module ne peut pas les distinguer et vous demande de vérifier.

## Installation

Téléchargez les fichiers depuis la [dernière version](https://github.com/matthew-pot/obsidian-folder-zones/releases/latest). Copiez `main.js`, `manifest.json` et `styles.css` dans `.obsidian/plugins/folder-zones/`, puis activez le module. L’arborescence apparaît sous forme d’onglet dans la barre latérale gauche, à côté de la liste des fichiers. Si vous la fermez, la commande **Ouvrir l’arborescence** la fait revenir.

## Développement

```
npm ci
npm test
npm run build
npm run perf
```

## Licence

[MIT](LICENSE). Bibliothèques incluses : [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

PARA est une marque de Forte Labs, LLC, déposée aux États-Unis. Ce module est un projet indépendant, qui n’est ni affilié à Forte Labs ni approuvé par cette société.
