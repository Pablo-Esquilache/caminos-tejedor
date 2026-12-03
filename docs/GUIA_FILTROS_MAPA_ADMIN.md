# Guía Detallada de Filtros y Capas del Mapa — Panel Web de Administración (Caminos Rurales)

Esta guía describe en lenguaje claro qué muestra y cómo funciona cada filtro del **Mapa General — Caminos Rurales** (`/admin` → `AdminMap.tsx`), incluyendo los filtros avanzados de **Zonas Bajas / Relieve (MDE)** y **Satélite Reciente / Agua Detectada (Copernicus Sentinel-2 10 m + respaldo NASA GIBS)**.

---

## 1. Panel Flotante de Capas (`Capas y Filtros del Mapa`)

* **Botón `"Ver mapa ▲"` / `"Abrir ▼"` (fijo arriba):**
  * Al hacer clic en **`Ver mapa ▲`**, el cuadro de filtros se repliega en una pastilla compacta arriba a la izquierda para despejar todo el mapa sin apagar ninguna capa activa. Si la capa satelital está encendida, la pastilla sigue mostrando el satélite y la fecha activa.
  * Al hacer clic en **`Abrir ▼`**, se despliega nuevamente.
  * Si el panel tiene muchos controles abiertos, cuenta con scroll interno manteniendo el encabezado siempre fijo arriba.
* **Selector de mapa base (abajo a la izquierda):** Alterna entre **`Satélite + Caminos`** (foto aérea de alta definición con calles) y **`Mapa Vial`** (cartografía vial limpia).
* **Créditos (`ⓘ` abajo a la derecha):** Muestra la atribución oficial de los mapas base (`Mapbox / OpenStreetMap / Esri`) y de los productos satelitales (`Copernicus Sentinel-2 CDSE / NASA GIBS / OPERA DSWx / MODIS`).

---

## 2. Capas Municipales Base (Vectoriales)

Todas estas capas se dibujan **por encima** del mapa base y de cualquier capa satelital, para que las líneas y puntos nunca queden tapados:

1. **Red Consolidada de Caminos** *(encendida por defecto)*:
   * Muestra los tramos oficiales de caminos rurales consolidados, coloreados y con grosor según su jerarquía vial:
     * **Troncal:** rojo (más ancho)
     * **Principal:** naranja
     * **Secundario:** azul
     * **Vecinal:** verde
   * **Al hacer clic en un tramo:** abre una ficha con nombre normalizado, jerarquía, longitud total, cantidad de recorridos aprobados y, si ya fue analizado con relieve, su cota mínima/máxima (m s.n.m.) y si presenta tramo bajo detectado.
2. **Reclamos Viales Activos (Cluster + Tramos)** *(encendido por defecto)*:
   * Muestra **únicamente reclamos activos** (`Recibido`, `En evaluación`, `En proceso`), ocultando automáticamente los `Solucionados` y `Desestimados` para mantener limpio el mapa operativo (el historial completo sigue disponible en la bandeja *Reclamos* y en *Estadísticas*).
   * Dibuja tanto **reclamos puntuales** (agrupados en clusters numerados al alejar el zoom) como **reclamos con tramo** (líneas de 2 o más vértices coloreadas según estado).
   * Los colores indican estado (**rojo:** recibido; **amarillo/naranja:** en evaluación o en proceso) y el tamaño del punto indica prioridad.
   * **Al hacer clic en un punto o tramo de reclamo:** muestra título, categoría, estado, prioridad y botón **`Gestionar este reclamo`** (que abre el detalle con el tramo completo encuadrado).
3. **Recorridos pendientes de revisión** *(encendido por defecto)*:
   * Muestra con línea punteada naranja los recorridos enviados por vecinos que todavía esperan aprobación o rechazo administrativo.
4. **Intervenciones Viales** *(encendida por defecto)*:
   * **Línea sólida (color según tipo de obra):** trabajos lineales aprobados.
   * **Línea punteada naranja:** trabajos lineales programados, en ejecución o por aprobar.
   * **Círculos:** obras puntuales (alcantarillas, bacheo, etc.).
   * **Al hacer clic:** muestra obra, equipo/maquinaria asignada y longitud trabajada neta o planificada.
5. **Trazas individuales aprobadas** *(apagada por defecto)*:
   * Muestra con línea verde las trazas individuales ya aprobadas que alimentaron la Red Consolidada.

---

## 3. Filtro Avanzado: Zonas Bajas / Relieve (MDE)

* **Estado inicial:** Apagado por defecto.
* **Qué muestra en el mapa:** Resalta en **color celeste neón (con borde oscuro)** los subtramos de caminos consolidados donde el análisis altimétrico detectó una **depresión o cubeta relativa** propensa a acumular agua.
* **Cómo funciona por dentro (Copernicus DEM 90 m):**
  * Para cada tramo consolidado, toma muestras de elevación cada ~90 metros (hasta 250 muestras por tramo, cubriendo más de 22 km sin perder detalle) consultando el modelo digital de elevación **Copernicus DEM GLO-90**.
  * Utiliza un **detector de depresiones cóncavas bilaterales**: evalúa si un sector del camino está más bajo que **ambos** bordes (hacia atrás y hacia adelante, tomando la cota de desborde `min(máximo izquierdo, máximo derecho)`), aplicando suavizado para filtrar ruido puntual del satélite y exigiendo al menos 2 muestras contiguas (~180 m) con profundidad `>= 0,55 m` suavizada (`>= 0,65 m` cruda y pico `>= 0,70 m`).
  * **Ventaja clave:** Una pendiente suave y continua (donde el terreno baja hacia un canal o arroyo y el agua escurre) **no** se marca como zona baja; solo se marcan los bajos cerrados o cubetas donde el agua tiende a estancarse.
* **Controles e interacción:**
  * Si existen tramos consolidados sin analizar en la zona visible, aparece el botón azul **`Calcular Zonas Bajas (N tramo/s nuevos)`** para procesarlos bajo demanda y guardarlos en la base.
  * Si hay más de 300 zonas bajas en la ventana visible, muestra un aviso para acercar el zoom.
  * **Al hacer clic en una línea celeste:** se abre abajo un panel con el **Perfil Longitudinal de Elevación** (gráfico cota vs. distancia en metros, cota mínima/máxima s.n.m., desnivel y puntos azules marcando el bajo).
* **Limitación importante:** Es un **indicio macro** a escala de 90 metros para priorizar inspecciones. No reemplaza un relevamiento topográfico ni detecta pozos chicos o alcantarillas tapadas de pocos metros.

---

## 4. Filtro Avanzado: Imagen Satelital Reciente / Agua Detectada (Copernicus Sentinel-2 10 m + NASA GIBS)

* **Estado inicial:** Apagado por defecto (no consume cuota ni hace pedidos hasta que el administrador tilda la casilla).
* **Proveedor predeterminado:** Al activarlo arranca automáticamente en **`Sentinel-2 Agua MNDWI (10 m · Copernicus)`**, con 3× más nitidez que NASA GIBS, descarte automático de nubes y **caché compartida en Supabase Storage** (`sentinel-tiles-cache`) para cuidar la cuota gratuita mensual (10.000 requests/mes).
* **Respaldo manual y automático (NASA GIBS):** En el mismo selector se conservan los **4 productos de NASA GIBS** para cambiar manualmente cuando se desee comparar fechas o cobertura diaria. Además, si Copernicus agotara cuota o devolviera error temporal (`503`/`429`), un **circuit breaker** conmuta automáticamente a NASA GIBS mostrando un aviso discreto.
* **Controles del panel:**
  * **Fuente satelital:** Selector agrupado en **Copernicus Sentinel-2 (10 m · Predeterminado)** y **NASA GIBS (Respaldo · 30 m – 250 m)**. Al cambiar de producto, la opacidad se ajusta automáticamente al valor recomendado.
  * **Fecha UTC de observación:**
    * En Sentinel-2 consulta el **Catalog API de Copernicus** vía proxy seguro (`/.netlify/functions/sentinel-tiles?action=dates`) y ofrece las últimas pasadas con baja nubosidad (aplicando una ventana corta de 5 días `leastCC` sin huecos de órbita y con costo fijo de `1,0 PU` por tile 512×512).
    * En NASA GIBS sondea los últimos 15 días en UTC sobre el partido (`sessionStorage`).
    * Con **`◀ Ant.`** y **`Sig. ▶`** se salta entre fechas con pasada real, y el calendario permite elegir manualmente cualquier fecha.
  * **Opacidad (`20%` a `95%`):** Ajusta en vivo la transparencia sin volver a descargar tiles.

### Detalle de los 6 Productos Satelitales Disponibles

| Producto en el selector | Proveedor / Resolución | Frecuencia | Qué muestra y cómo leer los colores | Cuándo usarlo y limitaciones |
| :--- | :---: | :---: | :--- | :--- |
| **1. Sentinel-2 Agua MNDWI** *(predeterminado)* | **Copernicus · 10 m/píxel** (zoom 11–15) | Cada **2 a 5 días** (ventana 5 d `leastCC`) | Capa transparente sin fondo blanco: **azul intenso** = espejo de agua / laguna clara; **celeste** = agua superficial / anegamiento en bajos. Nubes y sombras filtradas automáticamente vía banda `SCL`. | Mejor opción para detectar **bajos anegados y agua cerca de caminos rurales** con 3× más nitidez que NASA y sin tapar el mapa base. Requiere días sin cobertura total de nubes. |
| **2. Sentinel-2 Color Real** | **Copernicus · 10 m/píxel** (zoom 11–15) | Cada **2 a 5 días** (ventana 5 d `leastCC`) | Foto satelital verdadera de esa semana (a diferencia del mapa satelital HD de fondo, que suele tener meses/años): **azul oscuro/negro** = agua/lagunas; **blanco brillante** = nubes. | Ideal para **confirmar visualmente a ojo** lo que marca en azul *Agua MNDWI*, verificar si había nubes ese día o comprobar si un bajo ya secó tras una lluvia. |
| **3. NASA MODIS Infrarrojo 7-2-1** *(respaldo automático)* | **NASA GIBS · 250 m/píxel** | **Diaria** | Falso color continuo: **azul oscuro / negro** = agua y suelos muy anegados; **verde brillante** = vegetación; **marrón/naranja** = suelo arado; **celeste** = nubes. | Contexto regional diario del partido completo tras lluvias fuertes. A 250 m no distingue caminos puntuales de 6–10 m. |
| **4. NASA Color Real (HLS Sentinel-2)** | **NASA GIBS · 30 m/píxel** | Cada **2 a 5 días** | Foto satelital reciente armonizada en color real (30 m). | Respaldo óptico si Sentinel-2 directo no está disponible. |
| **5. NASA Radar Sentinel-1 (OPERA DSWx-S1)** | **NASA GIBS · 30 m/píxel** | Cada **2 a 6 días** | Radar SAR (atraviesa nubes): **azul** = agua abierta; **verde** = vegetación inundada; **blanco opaco** = suelo seco; **gris** = sombra radar. | Útil cuando el cielo estuvo **nublado varios días seguidos**. Pinta el suelo seco de blanco opaco (opacidad inicial 45%). |
| **6. NASA Óptico HLS (OPERA DSWx-HLS)** | **NASA GIBS · 30 m/píxel** | Cada **2 a 5 días** | Clasificación óptica de agua: **azul** = agua abierta; **celeste** = agua parcial; **blanco opaco** = suelo seco; **gris** = nube. | Respaldo óptico de clasificación automática de agua. |

> **Regla práctica de interpretación:** Incluso a 10 m (Sentinel-2), un satélite sirve como **contexto e indicio de alta resolución** para priorizar inspecciones y cruzar contra los **reclamos con foto y tramo georreferenciado**, los **recorridos GPS** y la capa de **Zonas Bajas (MDE)**.
