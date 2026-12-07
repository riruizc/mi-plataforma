import { NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'

// OpenRouteService apagó api.openrouteservice.org (nov. 2026) y lo reemplazó
// por api.heigit.org. La misma ORS_API_KEY funciona con las URLs nuevas.
const ORS_OPTIMIZATION_URL = 'https://api.heigit.org/vroom/v0'
const ORS_DIRECTIONS_URL = 'https://api.heigit.org/openrouteservice/v2/directions/driving-car/geojson'

// ORS acepta máximo 50 ubicaciones por solicitud y el punto de salida cuenta
// como una, así que el tope de paradas es 49.
const MAX_PARADAS = 49

// Traduce una respuesta de error de ORS a un motivo legible en español.
// Nunca incluye la API key: solo el código HTTP y el mensaje que devolvió ORS.
function motivoOrs(status: number, texto: string): string {
  if (status === 401 || status === 403) {
    return 'ORS rechazó la API key. Revisa ORS_API_KEY en Vercel.'
  }
  if (status === 429) {
    return 'Se agotó la cuota de ORS.'
  }
  let mensaje = texto
  try {
    const parsed = JSON.parse(texto)
    mensaje =
      parsed?.error?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : '') ||
      parsed?.message ||
      texto
  } catch {
    // No era JSON (p. ej. una página HTML): usar el texto tal cual
  }
  // Limpiar HTML y recortar para no devolver páginas enteras al cliente
  mensaje = String(mensaje).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
  return `ORS respondió ${status}: ${mensaje || 'sin mensaje'}`
}

export async function POST(req: NextRequest) {
  try {
    const cookieStore = await cookies()
    const supabaseAuth = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookies: {
          getAll() { return cookieStore.getAll() },
          setAll() {},
        },
      }
    )
    const { data: { user } } = await supabaseAuth.auth.getUser()
    if (!user) {
      return NextResponse.json(
        { error: 'No autorizado', motivo: 'Tu sesión expiró, vuelve a entrar.' },
        { status: 401 }
      )
    }

    // Validación de entrada. Antes se accedía directo a origin.lng y a
    // jobs.map(): un body sin `origin` o con `jobs` no-array tumbaba la
    // función, y no había ningún tope de paradas, así que cualquier usuario
    // autenticado podía quemar la cuota de OpenRouteService con un solo POST.
    const body = await req.json().catch(() => null)
    const jobs = Array.isArray(body?.jobs) ? body.jobs : null
    const origin = body?.origin

    const isCoord = (v: any) =>
      v != null &&
      Number.isFinite(Number(v.lat)) && Number.isFinite(Number(v.lng)) &&
      Math.abs(Number(v.lat)) <= 90 && Math.abs(Number(v.lng)) <= 180

    if (!jobs || jobs.length === 0) {
      const msg = 'Selecciona al menos 1 parada'
      return NextResponse.json({ error: msg, motivo: msg }, { status: 400 })
    }
    if (jobs.length > MAX_PARADAS) {
      const msg = `Seleccionaste ${jobs.length} paradas y el máximo es ${MAX_PARADAS}. Divide la ruta en dos.`
      return NextResponse.json({ error: msg, motivo: msg }, { status: 400 })
    }
    if (!isCoord(origin)) {
      const msg = 'Falta el punto de salida o sus coordenadas son inválidas'
      return NextResponse.json({ error: msg, motivo: msg }, { status: 400 })
    }
    if (!jobs.every(isCoord)) {
      const msg = 'Uno de los pedidos tiene coordenadas inválidas'
      return NextResponse.json({ error: msg, motivo: msg }, { status: 400 })
    }

    const apiKey = process.env.ORS_API_KEY
    if (!apiKey) {
      return NextResponse.json(
        { error: 'Sin API key', motivo: 'Falta ORS_API_KEY en Vercel.' },
        { status: 500 }
      )
    }

    // Construir jobs para ORS Optimization
    const vehicles = [{
      id: 1,
      profile: 'driving-car',
      start: [origin.lng, origin.lat],
    }]

    const orsJobs = jobs.map((j: any, i: number) => ({
      id: i + 1,
      location: [j.lng, j.lat],
      description: j.id,
    }))

    const res = await fetch(ORS_OPTIMIZATION_URL, {
      method: 'POST',
      headers: {
        'Authorization': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ vehicles, jobs: orsJobs }),
    })

    if (!res.ok) {
      const texto = await res.text()
      console.error('ORS error:', res.status, texto)
      return NextResponse.json(
        { error: 'ORS falló', motivo: motivoOrs(res.status, texto) },
        { status: 502 }
      )
    }

    const data = await res.json()
    // Extraer orden optimizado
    const steps = data.routes?.[0]?.steps?.filter((s: any) => s.type === 'job') || []

    // Get ordered jobs to call Directions for geometry + real distance
    const orderedJobs = steps
      .map((s: any) => jobs[s.id - 1])
      .filter(Boolean)

    // Paradas que ORS no pudo ubicar en una pista: antes se perdían de la
    // ruta. Se agregan al final para que ningún pedido desaparezca.
    const unassignedJobs = (Array.isArray(data.unassigned) ? data.unassigned : [])
      .map((u: any) => jobs[u.id - 1])
      .filter(Boolean)

    const vistos = new Set<string>()
    const orderedIds: string[] = []
    for (const j of [...orderedJobs, ...unassignedJobs]) {
      if (j?.id != null && !vistos.has(j.id)) {
        vistos.add(j.id)
        orderedIds.push(j.id)
      }
    }
    const unassignedCount = unassignedJobs.length

    const coordinates = [
      [origin.lng, origin.lat],
      ...orderedJobs.map((j: any) => [j.lng, j.lat]),
    ]

    let totalKm = 0
    let geometry: number[][] = []

    if (coordinates.length >= 2) {
      try {
        const dirRes = await fetch(ORS_DIRECTIONS_URL, {
          method: 'POST',
          headers: { 'Authorization': apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ coordinates }),
        })
        if (dirRes.ok) {
          const dirData = await dirRes.json()
          const route = dirData.features?.[0]
          totalKm = parseFloat(((route?.properties?.summary?.distance || 0) / 1000).toFixed(1))
          geometry = route?.geometry?.coordinates || []
        } else {
          const texto = await dirRes.text()
          console.error('ORS directions error:', dirRes.status, texto)
        }
      } catch (e) {
        console.error('ORS directions error:', e)
      }
    }

    return NextResponse.json({ orderedIds, totalKm, geometry, unassignedCount })
  } catch (e: any) {
    // Nunca devolver e.message al cliente: filtra detalles internos
    // (rutas de archivos, nombres de tablas, mensajes de Postgres).
    console.error('[optimize-route]', e)
    return NextResponse.json(
      { error: 'No se pudo optimizar la ruta', motivo: 'Error interno del servidor al optimizar la ruta.' },
      { status: 500 }
    )
  }
}
