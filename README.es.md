[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh-CN.md) | [Deutsch](README.de.md) | [繁體中文](README.zh-TW.md) | [한국어](README.ko.md) | [Français](README.fr.md) | **Español (Latinoamérica)** | [Português (Brasil)](README.pt-BR.md) | [Русский](README.ru.md) | [Українська](README.uk.md)

# Folder Zones

Clasifica carpetas completas, notas individuales y otros archivos, como PDF e imágenes, en cinco zonas: basta con arrastrarlos, y tus archivos no se mueven.

Arrastra carpetas a las zonas. Tus archivos se quedan donde están.

![Arrastra carpetas a las zonas. Tus archivos se quedan donde están.](assets/sort.gif)

Abre una carpeta, pon las cosas en el orden que quieras y haz referencia a un recurso desde un proyecto.

![Abre una carpeta, pon las cosas en el orden que quieras y haz referencia a un recurso desde un proyecto.](assets/open.gif)

Archiva lo que ya terminaste. Las notas archivadas son de solo lectura y puedes sacarlas en cualquier momento.

![Archiva lo que ya terminaste. Las notas archivadas son de solo lectura y puedes sacarlas en cualquier momento.](assets/archive.gif)

> Estado: 0.1.1, aún sin probar en celulares ni con servicios de sincronización reales. Haz primero una copia de seguridad de tu bóveda. Consulta [CHANGELOG.md](CHANGELOG.md).

## Las zonas

| Zona | Qué va ahí |
|---|---|
| **Projects** | Trabajo con un objetivo y una fecha límite. Ambos son obligatorios. |
| **Areas** | Lo que tienes a tu cargo sin fecha de término. |
| **Resources** | Referencias útiles y temas de interés, incluidos los que usas a menudo. |
| **Archives** | Trabajo terminado o inactivo. |
| **Unsorted** | Todo lo que aún no has clasificado. |

Los colores siguen esa prioridad: Projects es la zona que más destaca y Archives la que menos. Unsorted solo tiene color mientras haya algo pendiente ahí. Puedes elegir el color de cada zona en los ajustes.

## Qué hace

- **Inicio, iconos y un árbol.** La pantalla de inicio muestra las cinco zonas, con las subcarpetas como ramas debajo de su carpeta. Abre una zona o una carpeta y su contenido aparece en la barra lateral derecha como iconos o como lista, encima de los detalles de lo que selecciones (mantén presionada Cmd/Ctrl para abrirlo en el área principal), o explora todo en un árbol en la barra lateral. La pantalla de inicio también puede ser la pantalla inicial de Obsidian, y el árbol puede ocupar el lugar de la lista de archivos al iniciar.
- **Arrastrar y soltar.** Arrastra elementos entre zonas, carpetas y vistas, o usa el menú, el teclado o los comandos. También puedes arrastrar un grupo completo de una etiqueta o un mes, o archivos y carpetas desde la lista de archivos de Obsidian. Arrastra los elementos en la pantalla de inicio, en la barra lateral derecha o en el árbol para ponerlos en el orden que quieras, o arrastra el encabezado de una zona sobre otro para intercambiar las dos.
- **Seleccionar, copiar y pegar.** Arrastra un recuadro desde un espacio vacío para seleccionar varios elementos. Copiar, cortar y pegar funcionan desde el menú contextual y con Cmd/Ctrl+C, X y V.
- **Etiquetas.** Haz clic derecho en una nota para agregarle una etiqueta, o en una carpeta para etiquetar todas sus notas.
- **Recordatorios.** Folder Zones te avisa cuando se acerca la fecha límite de un proyecto, el mismo día y justo después de que pasa. También puedes crear tu propio recordatorio con fecha, hora y una nota desde el menú contextual. En cualquier zona excepto Archives, una subcarpeta puede tener su propia fecha límite y sus propios recordatorios, independientes de la carpeta principal.
- **Los archivos se quedan donde están.** Mover algo entre zonas cambia su registro, no su ubicación. Los archivos solo se mueven cuando los sueltas dentro de una carpeta o los sacas de ella, y entonces Obsidian actualiza los enlaces según tus ajustes.
- **Referencias.** Copia un recurso en un proyecto (mantén presionada Option en Mac o Ctrl en otros sistemas mientras arrastras) para hacer referencia a él sin duplicarlo. Si editas un recurso que se usa en varios lugares, eliges entre crear una copia separada y cambiar el compartido. Los cambios de una copia se pueden proponer al original.
- **Lo archivado no cambia.** Al archivar se guardan las notas, sus adjuntos y la versión de cada nota a la que hacen referencia. Las notas archivadas no se pueden editar en Obsidian; si otro programa modifica una, se te avisa y puedes restaurarla. Puedes sacar algo de Archives en cualquier momento, y la versión archivada se conserva.
- **Revisión.** Muestra los proyectos sin actividad reciente, los proyectos sin objetivo y lo que ya no se usa. Nada cambia por sí solo.
- **Búsqueda** en nombres y texto, también en japonés, con filtros como `in:archive`.
- **Papelera.** Lo que descartas se queda en su lugar hasta que lo elimines definitivamente.
- **Deshacer** casi cualquier operación. La eliminación definitiva no se puede deshacer.
- **Varios dispositivos.** Cada dispositivo escribe solo en su propio registro, así que tu servicio de sincronización no tiene ningún archivo compartido que pueda causar conflictos.
- **Puedes dejarlo cuando quieras.** Exporta todo a carpetas normales por zona, o quita de tus notas todas las claves del complemento.

La interfaz sigue el idioma de Obsidian: inglés, japonés, chino (simplificado y tradicional), alemán, coreano, francés, español (Latinoamérica), portugués (Brasil), ruso y ucraniano. En los demás idiomas se muestra en inglés, y los nombres de las zonas son iguales en todos. Las traducciones que no son la inglesa ni la japonesa aún no han sido revisadas por hablantes nativos; las correcciones son bienvenidas.

## Dónde se guardan los datos

- **En tus notas:** propiedades cuyos nombres empiezan con `folderzones_`. Solo se modifican otras dos: `aliases`, cuando el título es distinto del nombre del archivo, y `tags`, cuando agregas o quitas etiquetas.
- **Otros archivos (PDF, imágenes, lienzos, etc.):** no se escribe nada en ellos. Su zona y su lugar se guardan en el registro de operaciones.
- **En tu bóveda:** una carpeta `_folder-zones` con el registro de operaciones y las versiones guardadas. **No la elimines**: ahí están las versiones archivadas. Con Obsidian Sync, activa *Sincronizar todos los otros tipos*. Puedes agregar `_folder-zones/` a *Archivos excluidos* para que no aparezca en la búsqueda.
- **En este dispositivo, fuera de la bóveda:** el identificador del dispositivo en el almacenamiento local, y el índice de búsqueda y el historial de uso en IndexedDB.
- **Portapapeles:** solo se escribe en él cuando copias elementos o enlaces.
- **Red:** ninguna. El complemento no envía nada a ningún lugar y no hay telemetría.

Instalar el complemento no escribe nada en tu bóveda hasta que clasifiques algo o ejecutes la configuración.

## Límites

- Los recordatorios solo aparecen mientras Obsidian está abierto; los que se hayan perdido aparecen la próxima vez que lo abras. En celulares aparecen solo dentro de Obsidian.
- Las notas archivadas solo están protegidas dentro de Obsidian. Otras aplicaciones aún pueden modificar los archivos; el complemento lo detecta y ofrece restaurarlos.
- La eliminación definitiva no alcanza las copias de seguridad, el historial de tu servicio de sincronización ni los dispositivos que no se han sincronizado.
- Una nota cuyas propiedades (YAML) no se pueden leer no se puede clasificar ni archivar hasta que las corrijas, para que no se pierda nada de lo que contienen.
- Los archivos que no son notas no pueden tener etiquetas, y los archivos de más de 200 MB no se pueden archivar por sí solos. Si renombras uno de estos archivos fuera de Obsidian y otro archivo tiene el mismo tamaño y la misma hora, el complemento no puede distinguirlos y te pide que lo compruebes.

## Instalación

Descarga los archivos de la [última versión](https://github.com/matthew-pot/obsidian-folder-zones/releases/latest). Copia `main.js`, `manifest.json` y `styles.css` en `.obsidian/plugins/folder-zones/` y luego activa el complemento. El árbol aparece como una pestaña en la barra lateral izquierda, junto a la lista de archivos. Si la cierras, el comando **Abrir árbol** la recupera.

## Desarrollo

```
npm ci
npm test
npm run build
npm run perf
```

## Licencia

[MIT](LICENSE). Bibliotecas incluidas: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

PARA es una marca de Forte Labs, LLC, registrada en Estados Unidos. Este complemento es un proyecto independiente, sin afiliación con Forte Labs ni respaldo de su parte.
