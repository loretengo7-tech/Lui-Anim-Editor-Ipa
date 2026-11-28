# Anime Studio Mobile

Esta edición abre el editor móvil en cualquier tamaño de pantalla. Incluye las
correcciones de preview y audio, selección táctil y gestión de marcadores.

El editor guarda sus proyectos, archivos importados, preferencias y sesiones en
espacios de almacenamiento propios. Para traer un proyecto de otra edición,
exportá el archivo `.aeproject` desde **Projects** y abrilo en la edición móvil.
Si el proyecto usa medios locales, importá también esos archivos para volver a
vincularlos. Ambas ediciones usan el mismo servicio de cuentas e IA.

## GitHub Pages

En **Settings → Pages → Build and deployment**, seleccioná **GitHub Actions**.
El workflow **Deploy to GitHub Pages** publica `site-pages.zip` desde `main`.
Si instalaste la edición con **Importar y publicar editor móvil**, ese workflow
se encarga de la publicación al actualizar `site-pages.zip`.
El ZIP contiene `index.html` en su raíz y tiene que estar compilado para la ruta
del repositorio `Lui-Anim-Editor-Ipa`:

```bash
cd source
npm ci
NEXT_PUBLIC_BASE_PATH=/Lui-Anim-Editor-Ipa bash scripts/build-static.sh
archive_dir="$(mktemp -d)"
(cd dist-static && zip -qr "$archive_dir/site-pages.zip" .)
mv "$archive_dir/site-pages.zip" ../site-pages.zip
rmdir "$archive_dir"
```

`site.zip` contiene la compilación sin subruta para el empaquetado nativo. El
workflow de iOS genera una IPA sin firma con el identificador
`com.animestudio.mobile`. GitHub Pages puede agregarse a la pantalla de inicio
desde Safari sin firmar una IPA.
