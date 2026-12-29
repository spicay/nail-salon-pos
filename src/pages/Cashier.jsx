import { useEffect, useRef, useState } from 'react'
import { supabase, ensureDeviceSession } from '../lib/supabaseClient'
import { useStaff } from '../lib/StaffContext'
import { format } from 'date-fns'

const MAX_PHOTOS = 6

function isPhotoFile(f) {
  return (f.type && f.type.startsWith('image/')) || /\.(jpe?g|png|heic|heif|webp)$/i.test(f.name || '')
}

// Shrinks a photo to max 1280px JPEG so uploads are fast and storage lasts
async function compressImage(file, stampLines = [], maxDim = 1280, quality = 0.72) {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image()
      i.onload = () => resolve(i)
      i.onerror = reject
      i.src = url
    })
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.naturalWidth * scale)
    canvas.height = Math.round(img.naturalHeight * scale)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    if (stampLines.length > 0) {
      // date/time label burned into the bottom-right corner of the photo
      const fontSize = Math.max(14, Math.round(canvas.width * 0.032))
      const pad = Math.round(fontSize * 0.6)
      const lineH = Math.round(fontSize * 1.3)
      ctx.font = `600 ${fontSize}px -apple-system, Helvetica, Arial, sans-serif`
      ctx.textBaseline = 'top'
      const widest = Math.max(...stampLines.map(t => ctx.measureText(t).width))
      const boxW = Math.ceil(widest + pad * 2)
      const boxH = lineH * stampLines.length + pad * 2 - (lineH - fontSize)
      const x = canvas.width - boxW - pad
      const y = canvas.height - boxH - pad
      ctx.fillStyle = 'rgba(0,0,0,0.62)'
      ctx.fillRect(x, y, boxW, boxH)
      ctx.fillStyle = '#ffffff'
      stampLines.forEach((t, i) => ctx.fillText(t, x + pad, y + pad + i * lineH))
    }
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
    if (!blob) throw new Error('Could not process photo')
    return blob
  } finally {
    URL.revokeObjectURL(url)
  }
}

// Loads html2canvas from CDN once, caches on window
function loadHtml2Canvas() {
  return new Promise((resolve, reject) => {
    if (window.html2canvas) { resolve(window.html2canvas); return }
    const script = document.createElement('script')
    script.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js'
    script.onload = () => resolve(window.html2canvas)
    script.onerror = reject
    document.head.appendChild(script)
  })
}

export default function Cashier() {
  const { staff } = useStaff()
  const [services, setServices] = useState([])
  const [staffList, setStaffList] = useState([])
  const [customers, setCustomers] = useState([])
  const [settings, setSettings] = useState(null)
  const [cart, setCart] = useState([])
  const [customerId, setCustomerId] = useState('')
  const [discountPct, setDiscountPct] = useState(0)
  const [discountNote, setDiscountNote] = useState('')
  const [discountApprover, setDiscountApprover] = useState(null) // owner who approved (when staff is not the owner)
  const [showOwnerPin, setShowOwnerPin] = useState(false)
  const [ownerPin, setOwnerPin] = useState('')
  const [ownerPinError, setOwnerPinError] = useState('')
  const [ownerPinBusy, setOwnerPinBusy] = useState(false)
  const [taxRate, setTaxRate] = useState(0)
  const [tips, setTips] = useState([{ staff_id: '', amount: 0 }])
  const [paymentMethod, setPaymentMethod] = useState('cash')
  const [saving, setSaving] = useState(false)
  const [receipt, setReceipt] = useState(null)
  const [photos, setPhotos] = useState([]) // [{ blob, url }]
  const [photoBusy, setPhotoBusy] = useState(false)
  const cameraRef = useRef(null)
  const libraryRef = useRef(null)

  useEffect(() => { loadAll() }, [])

  async function loadAll() {
    const [s, st, c, biz] = await Promise.all([
      supabase.from('services').select('*').eq('active', true).order('category'),
      supabase.from('staff').select('*').eq('active', true).order('full_name'),
      supabase.from('customers').select('*').order('full_name'),
      supabase.from('business_settings').select('*').single(),
    ])
    setServices(s.data || [])
    setStaffList(st.data || [])
    setCustomers(c.data || [])
    if (biz.data) { setSettings(biz.data); setTaxRate(Number(biz.data.tax_rate) || 0) }
  }

  function addService(svc) {
    const existing = cart.findIndex(c => c.id === svc.id)
    if (existing >= 0) {
      setCart(c => c.map((item, i) => i === existing ? { ...item, qty: item.qty + 1 } : item))
    } else {
      setCart(c => [...c, {
        id: svc.id, name: svc.name, unitPrice: Number(svc.price),
        qty: 1, technician_id: staffList[0]?.id || ''
      }])
    }
  }

  function updateQty(idx, delta) {
    setCart(c => c.map((item, i) => {
      if (i !== idx) return item
      const newQty = item.qty + delta
      return newQty <= 0 ? null : { ...item, qty: newQty }
    }).filter(Boolean))
  }

  function updateTechnician(idx, technician_id) {
    setCart(c => c.map((item, i) => i === idx ? { ...item, technician_id } : item))
  }

  function removeCartItem(idx) {
    setCart(c => c.filter((_, i) => i !== idx))
  }

  // ----- tips (kept separate from the sale total) -----
  function updateTip(idx, patch) {
    setTips(t => t.map((row, i) => i === idx ? { ...row, ...patch } : row))
  }
  function addTipRow() {
    setTips(t => [...t, { staff_id: '', amount: 0 }])
  }
  function removeTipRow(idx) {
    setTips(t => t.filter((_, i) => i !== idx))
  }

  // ----- owner approval for discounts -----
  async function unlockDiscount() {
    if (!ownerPin) return
    setOwnerPinBusy(true); setOwnerPinError('')
    await ensureDeviceSession()
    const { data, error } = await supabase.from('staff').select('id, full_name')
      .eq('pin_code', ownerPin).eq('role', 'owner').eq('active', true).limit(1)
    setOwnerPinBusy(false)
    if (error || !data || data.length === 0) { setOwnerPinError('Wrong owner PIN.'); setOwnerPin(''); return }
    setDiscountApprover(data[0]); setShowOwnerPin(false); setOwnerPin('')
  }
  function lockDiscount() {
    setDiscountApprover(null); setDiscountPct(0); setDiscountNote('')
  }

  // ----- proof of work photos -----
  async function addPhotos(fileList, source) {
    const files = Array.from(fileList || [])
    if (files.length === 0) return
    const valid = files.filter(isPhotoFile)
    if (valid.length < files.length) alert('Only photos are allowed. Other files were skipped.')
    const room = MAX_PHOTOS - photos.length
    if (valid.length > room) alert(`Maximum ${MAX_PHOTOS} photos per sale.`)
    const toAdd = valid.slice(0, Math.max(0, room))
    if (toAdd.length === 0) return
    setPhotoBusy(true)
    const added = []
    for (const f of toAdd) {
      try {
        // camera photo = taken right now; gallery photo = the photo's own date
        const when = source === 'camera' ? new Date() : new Date(f.lastModified || Date.now())
        const stamp = [
          format(when, 'dd/MM/yyyy HH:mm:ss'),
          source === 'camera' ? 'Live camera' : 'From gallery',
        ]
        const blob = await compressImage(f, stamp)
        added.push({ blob, url: URL.createObjectURL(blob), stamp })
      } catch (e) {
        alert('One of the photos could not be read.')
      }
    }
    setPhotos(prev => [...prev, ...added])
    setPhotoBusy(false)
  }

  function removePhoto(idx) {
    setPhotos(prev => {
      URL.revokeObjectURL(prev[idx].url)
      return prev.filter((_, i) => i !== idx)
    })
  }

  const subtotal = cart.reduce((sum, item) => sum + item.unitPrice * item.qty, 0)
  // discount is entered in % and taken off the services subtotal (before tax)
  const discount = Math.round(subtotal * Math.min(100, Math.max(0, Number(discountPct) || 0)) / 100)
  // only the owner can give a discount (directly, or by typing the owner PIN)
  const isOwner = staff?.role === 'owner'
  const discountUnlocked = isOwner || !!discountApprover
  const discountApproverId = isOwner ? staff?.id : discountApprover?.id
  const taxAmount = (subtotal - discount) * (taxRate / 100)
  const total = subtotal - discount + taxAmount // tips are NOT part of the total
  // if the order has only one technician, the tip goes to them unless changed
  const cartTechIds = [...new Set(cart.map(i => i.technician_id).filter(Boolean))]
  const defaultTipStaff = cartTechIds.length === 1 ? cartTechIds[0] : ''
  const tipRows = tips
    .map(t => ({ staff_id: t.staff_id || defaultTipStaff, amount: Number(t.amount) || 0 }))
    .filter(t => t.amount > 0)
  const tipTotal = tipRows.reduce((s, t) => s + t.amount, 0)
  const customerPays = total + tipTotal

  // Proof of work is required for every sale
  const proofRequired = true
  const proofMissing = proofRequired && photos.length === 0

  async function checkout() {
    if (cart.length === 0) return
    if (proofMissing) {
      alert('Proof of work is required.\nPlease add at least 1 photo of the finished nails before completing the sale.')
      return
    }
    if (discount > 0) {
      if (!discountUnlocked) { alert('Only the owner can apply a discount.'); return }
      if (!discountNote.trim()) { alert('Please write the reason for the discount. It will be printed on the receipt.'); return }
    }
    if (tipRows.some(t => !t.staff_id)) {
      alert('Please choose which therapist receives the tip.')
      return
    }
    setSaving(true)
    const uploadedPaths = []
    let saved = false
    try {
      // 1. Upload the photos FIRST, so a sale is never saved without its proof
      if (photos.length > 0) {
        await ensureDeviceSession()
        const folder = (window.crypto && window.crypto.randomUUID) ? window.crypto.randomUUID() : String(Date.now())
        for (let i = 0; i < photos.length; i++) {
          const path = `${folder}/${Date.now()}-${i}.jpg`
          const up = await supabase.storage.from('proof-photos').upload(path, photos[i].blob, { contentType: 'image/jpeg', upsert: false })
          if (up.error) {
            throw new Error(`Photo ${i + 1} could not be uploaded (${up.error.message}). Nothing was saved. Check the internet connection and try again. If it keeps failing, make sure migration_4.sql was run in Supabase.`)
          }
          uploadedPaths.push(path)
        }
      }

      // 2. Save the sale
      const { data: txn, error: txnError } = await supabase.from('transactions').insert({
        customer_id: customerId || null,
        cashier_id: staff?.id,
        subtotal, discount_amount: discount, tax_amount: taxAmount,
        ...(discount > 0 ? { discount_percent: Number(discountPct), discount_note: discountNote.trim(), discount_approved_by: discountApproverId || null } : {}),
        tip_amount: tipTotal, total_amount: total,
        payment_method: paymentMethod,
      }).select().single()
      if (txnError) throw txnError

      const serviceRows = cart.flatMap(c =>
        Array.from({ length: c.qty }, () => ({
          transaction_id: txn.id,
          service_id: c.id,
          technician_id: c.technician_id || null,
          price: c.unitPrice,
          tip_amount: 0
        }))
      )
      const { error } = await supabase.from('transaction_services').insert(serviceRows)
      if (error) {
        await supabase.from('transactions').delete().eq('id', txn.id)
        throw error
      }

      // Record who received the tip (if this fails, undo the sale)
      if (tipRows.length > 0) {
        const { error: tipErr } = await supabase.from('transaction_tips').insert(
          tipRows.map(t => ({ transaction_id: txn.id, staff_id: t.staff_id, amount: t.amount }))
        )
        if (tipErr) {
          await supabase.from('transactions').delete().eq('id', txn.id)
          throw new Error(`The tip could not be saved (${tipErr.message}). Nothing was saved. Has migration_5.sql been run in Supabase?`)
        }
      }

      // 3. Link the photos to the sale (if this fails, undo the sale)
      if (uploadedPaths.length > 0) {
        const { error: linkErr } = await supabase.from('transaction_photos').insert(
          uploadedPaths.map(path => ({ transaction_id: txn.id, photo_path: path, uploaded_by: staff?.id || null }))
        )
        if (linkErr) {
          await supabase.from('transactions').delete().eq('id', txn.id)
          throw new Error(`The photos could not be linked to the sale (${linkErr.message}). Nothing was saved.`)
        }
      }
      saved = true

      const customer = customers.find(c => c.id === customerId)
      setReceipt({
        order_number: txn.order_number,
        ...txn,
        items: cart,
        customerName: customer?.full_name || 'Walk-in',
        customerPhone: customer?.phone || '',
        cashierName: staff?.full_name || '',
        createdAt: new Date(),
        proofCount: uploadedPaths.length,
        discountPct: Number(discountPct) || 0,
        discountNote: discount > 0 ? discountNote.trim() : '',
        tipRows: tipRows.map(t => ({ name: staffList.find(s => s.id === t.staff_id)?.full_name || 'Therapist', amount: t.amount })),
      })
      photos.forEach(p => URL.revokeObjectURL(p.url))
      setPhotos([])
      setCart([]); setCustomerId(''); setDiscountPct(0); setDiscountNote(''); setDiscountApprover(null); setTips([{ staff_id: '', amount: 0 }])
    } catch (e) {
      // sale was not saved: remove any photos already uploaded, keep the cart and photos on screen to retry
      if (!saved && uploadedPaths.length > 0) {
        try { await supabase.storage.from('proof-photos').remove(uploadedPaths) } catch (_) {}
      }
      alert('Sale NOT saved.\n' + e.message)
    }
    setSaving(false)
  }

  const grouped = services.reduce((acc, s) => {
    acc[s.category || 'other'] = acc[s.category || 'other'] || []
    acc[s.category || 'other'].push(s)
    return acc
  }, {})

  return (
    <div>
      <div className="page-header"><h1>Cashier</h1></div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 400px', gap: 20, alignItems: 'start' }}>
        <div className="card">
          {Object.entries(grouped).map(([cat, list]) => (
            <div key={cat} style={{ marginBottom: 18 }}>
              <h3 style={{ fontSize: 13, textTransform: 'uppercase', color: 'var(--muted)', marginBottom: 10, letterSpacing: '0.04em' }}>{cat.replace('_', ' ')}</h3>
              <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))' }}>
                {list.map(s => (
                  <button key={s.id} onClick={() => addService(s)} className="card" style={{ textAlign: 'left', padding: 14 }}>
                    <div style={{ fontWeight: 600, fontSize: 14.5 }}>{s.name}</div>
                    {s.description && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3, lineHeight: 1.35 }}>{s.description}</div>}
                    <div style={{ color: 'var(--rose)', fontWeight: 600, marginTop: 4 }}>Rp {Number(s.price).toLocaleString('id-ID')}</div>
                  </button>
                ))}
              </div>
            </div>
          ))}
          {services.length === 0 && <p style={{ color: 'var(--muted)' }}>No services yet. Add them under <strong>Services</strong> in the sidebar.</p>}
        </div>

        <div className="card" style={{ position: 'sticky', top: 0 }}>
          <h3 style={{ marginBottom: 14 }}>Current Order</h3>
          <select className="input" value={customerId} onChange={e => setCustomerId(e.target.value)} style={{ marginBottom: 12 }}>
            <option value="">Walk-in (no customer)</option>
            {customers.map(c => <option key={c.id} value={c.id}>{c.full_name}</option>)}
          </select>

          {cart.length === 0 && <p style={{ color: 'var(--muted)', fontSize: 14 }}>No items yet. Tap a service to add it.</p>}

          {cart.map((item, idx) => (
            <div key={idx} style={{ marginBottom: 14, paddingBottom: 14, borderBottom: '1px solid var(--line)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 6 }}>
                <span style={{ fontSize: 14, fontWeight: 600 }}>{item.name}</span>
                <button onClick={() => removeCartItem(idx)} style={{ color: 'var(--danger)', fontSize: 12, marginLeft: 8 }}>Remove</button>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <button onClick={() => updateQty(idx, -1)} style={{ width: 30, height: 30, borderRadius: 6, border: '1.5px solid var(--line)', background: 'white', fontSize: 16, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>−</button>
                <span style={{ fontWeight: 700, fontSize: 15, minWidth: 24, textAlign: 'center' }}>{item.qty}</span>
                <button onClick={() => updateQty(idx, 1)} style={{ width: 30, height: 30, borderRadius: 6, border: '1.5px solid var(--line)', background: 'white', fontSize: 16, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>+</button>
                <span style={{ fontSize: 12, color: 'var(--muted)', marginLeft: 4 }}>× Rp {item.unitPrice.toLocaleString('id-ID')}</span>
                <span style={{ fontWeight: 700, marginLeft: 'auto' }}>Rp {(item.unitPrice * item.qty).toLocaleString('id-ID')}</span>
              </div>
              <div>
                <label style={{ fontSize: 12, color: 'var(--muted)', display: 'block', marginBottom: 3 }}>Nail Technician</label>
                <select value={item.technician_id} onChange={e => updateTechnician(idx, e.target.value)} className="input" style={{ fontSize: 13, padding: '7px 10px' }}>
                  <option value="">No technician</option>
                  {staffList.map(s => <option key={s.id} value={s.id}>{s.full_name}</option>)}
                </select>
              </div>
            </div>
          ))}

          <div style={{ marginTop: 8 }}>
            {discountUnlocked ? (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                  <label style={{ fontSize: 13, color: 'var(--muted)' }}>Discount (%)</label>
                  {!isOwner && (
                    <button onClick={lockDiscount} style={{ fontSize: 12, color: 'var(--muted)', cursor: 'pointer' }}>Lock again</button>
                  )}
                </div>
                <input type="number" inputMode="decimal" min="0" max="100" step="any" className="input" value={discountPct}
                  onChange={e => setDiscountPct(Math.min(100, Math.max(0, Number(e.target.value) || 0)))}
                  style={{ marginBottom: 10, marginTop: 4 }} />
                {discount > 0 && (
                  <>
                    <div style={{ fontSize: 12, color: 'var(--success)', marginTop: -4, marginBottom: 10 }}>
                      {discountPct}% off = -Rp {discount.toLocaleString('id-ID')}
                    </div>
                    <label style={{ fontSize: 13, color: 'var(--muted)' }}>Reason for discount (printed on the receipt) *</label>
                    <input className="input" maxLength={80} value={discountNote}
                      onChange={e => setDiscountNote(e.target.value)}
                      placeholder="e.g. Birthday treat, loyal customer"
                      style={{ marginBottom: 10, marginTop: 4 }} />
                  </>
                )}
                {!isOwner && discountApprover && (
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: -4, marginBottom: 10 }}>Approved by {discountApprover.full_name}</div>
                )}
              </>
            ) : (
              <button className="btn btn-ghost" style={{ width: '100%', background: 'white', marginBottom: 10, fontSize: 13 }}
                onClick={() => setShowOwnerPin(true)}>
                🔒 Discount (owner PIN required)
              </button>
            )}
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Tip (Rp), kept separate from the total</label>
            {tips.map((t, idx) => (
              <div key={idx} style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 4, marginBottom: 8 }}>
                <select className="input" style={{ flex: 1.3, padding: '12px 10px' }}
                  value={t.staff_id || defaultTipStaff}
                  onChange={e => updateTip(idx, { staff_id: e.target.value })}>
                  <option value="">Tip goes to…</option>
                  {staffList.map(s => <option key={s.id} value={s.id}>{s.full_name}</option>)}
                </select>
                <input type="number" className="input" style={{ flex: 1 }} value={t.amount}
                  onChange={e => updateTip(idx, { amount: Number(e.target.value) || 0 })} />
                {tips.length > 1 && (
                  <button onClick={() => removeTipRow(idx)} style={{ color: 'var(--danger)', fontSize: 18, padding: '0 4px', cursor: 'pointer' }}>✕</button>
                )}
              </div>
            ))}
            <button onClick={addTipRow} style={{ fontSize: 12, color: 'var(--rose)', fontWeight: 600, marginBottom: 10, cursor: 'pointer' }}>
              + Split tip with another therapist
            </button>
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Payment Method</label>
            <select className="input" value={paymentMethod} onChange={e => setPaymentMethod(e.target.value)} style={{ marginTop: 4 }}>
              <option value="cash">Cash</option>
              <option value="card">Card</option>
              <option value="qris">QRIS</option>
              <option value="e_wallet">E-Wallet</option>
              <option value="split">Split</option>
            </select>
          </div>
          {/* Proof of work photos */}
          <div style={{ marginTop: 14, padding: 12, background: '#f7f3ee', borderRadius: 9 }}>
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 2 }}>Proof of Work (photos){proofRequired && <span style={{ color: 'var(--danger)' }}> * required</span>}</div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10 }}>
              Photograph the finished nails. Photos only, up to {MAX_PHOTOS} per sale. Date and time are stamped on each photo.
            </div>

            {proofMissing && cart.length > 0 && (
              <div style={{ fontSize: 12, color: 'var(--danger)', fontWeight: 600, marginBottom: 8 }}>
                Add at least 1 photo to complete this sale.
              </div>
            )}

            <input ref={cameraRef} type="file" accept="image/*" capture="environment" style={{ display: 'none' }}
              onChange={e => { addPhotos(e.target.files, 'camera'); e.target.value = '' }} />
            <input ref={libraryRef} type="file" accept="image/*" multiple style={{ display: 'none' }}
              onChange={e => { addPhotos(e.target.files, 'gallery'); e.target.value = '' }} />

            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn btn-ghost" style={{ flex: 1, background: 'white', fontSize: 13, minHeight: 44 }}
                disabled={photoBusy || photos.length >= MAX_PHOTOS} onClick={() => cameraRef.current?.click()}>
                📷 Take Photo
              </button>
              <button className="btn btn-ghost" style={{ flex: 1, background: 'white', fontSize: 13, minHeight: 44 }}
                disabled={photoBusy || photos.length >= MAX_PHOTOS} onClick={() => libraryRef.current?.click()}>
                🖼 From Gallery
              </button>
            </div>

            {photoBusy && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 8 }}>Processing photo…</div>}

            {photos.length > 0 && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginTop: 10 }}>
                {photos.map((p, idx) => (
                  <div key={p.url} style={{ position: 'relative' }}>
                    <img src={p.url} alt={`Proof ${idx + 1}`}
                      style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', borderRadius: 8, display: 'block', border: '1px solid var(--line)' }} />
                    {p.stamp && (
                      <div style={{ position: 'absolute', left: 4, right: 4, bottom: 4, background: 'rgba(0,0,0,0.62)', color: 'white', fontSize: 9, lineHeight: 1.3, padding: '2px 4px', borderRadius: 4 }}>
                        {p.stamp.map((t, i) => <div key={i}>{t}</div>)}
                      </div>
                    )}
                    <button onClick={() => removePhoto(idx)}
                      style={{ position: 'absolute', top: 4, right: 4, width: 24, height: 24, borderRadius: '50%', background: 'rgba(0,0,0,0.65)', color: 'white', fontSize: 13, lineHeight: '24px', cursor: 'pointer' }}>
                      ✕
                    </button>
                  </div>
                ))}
              </div>
            )}
            {photos.length > 0 && (
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 8 }}>{photos.length} of {MAX_PHOTOS} photos attached</div>
            )}
          </div>

          <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1.5px solid var(--ink)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14, marginBottom: 4 }}><span>Subtotal</span><span>Rp {subtotal.toLocaleString('id-ID')}</span></div>
            {discount > 0 && <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14, marginBottom: 4 }}><span>Discount ({discountPct}%)</span><span style={{ color: 'var(--success)' }}>-Rp {discount.toLocaleString('id-ID')}</span></div>}
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14, marginBottom: 4 }}><span>Tax ({taxRate}%)</span><span>Rp {taxAmount.toLocaleString('id-ID')}</span></div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 18, fontWeight: 700, marginTop: 8 }}><span>Total</span><span>Rp {total.toLocaleString('id-ID')}</span></div>
            {tipTotal > 0 && (
              <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--line)' }}>
                {tipRows.map((t, i) => (
                  <div key={i} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, color: 'var(--muted)', marginBottom: 2 }}>
                    <span>Tip for {staffList.find(s => s.id === t.staff_id)?.full_name || '(choose therapist)'}</span>
                    <span>Rp {t.amount.toLocaleString('id-ID')}</span>
                  </div>
                ))}
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 14, fontWeight: 600, marginTop: 4 }}>
                  <span>Customer pays (total + tip)</span><span>Rp {customerPays.toLocaleString('id-ID')}</span>
                </div>
              </div>
            )}
          </div>

          <button className="btn btn-accent" style={{ width: '100%', marginTop: 16 }} disabled={cart.length === 0 || saving || photoBusy || proofMissing} onClick={checkout}>
            {saving ? (photos.length > 0 ? 'Saving & uploading photos…' : 'Processing...') : proofMissing && cart.length > 0 ? '📷 Add proof photo to continue' : 'Complete Sale'}
          </button>
        </div>
      </div>

      {showOwnerPin && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 90 }}>
          <div className="card" style={{ width: 340 }}>
            <h3 style={{ marginBottom: 6 }}>Owner approval</h3>
            <p style={{ fontSize: 13, color: 'var(--muted)', marginBottom: 12 }}>Enter the owner PIN to give a discount on this order.</p>
            <input type="password" inputMode="numeric" autoFocus className="input" placeholder="Owner PIN" value={ownerPin}
              onChange={e => setOwnerPin(e.target.value.replace(/\D/g, ''))}
              onKeyDown={e => { if (e.key === 'Enter') unlockDiscount() }} />
            {ownerPinError && <div style={{ color: 'var(--danger)', fontSize: 13, marginTop: 8 }}>{ownerPinError}</div>}
            <div style={{ display: 'flex', gap: 10, marginTop: 14 }}>
              <button className="btn btn-ghost" style={{ flex: 1 }}
                onClick={() => { setShowOwnerPin(false); setOwnerPin(''); setOwnerPinError('') }}>Cancel</button>
              <button className="btn btn-accent" style={{ flex: 1 }} disabled={ownerPinBusy || !ownerPin} onClick={unlockDiscount}>
                {ownerPinBusy ? 'Checking…' : 'Unlock'}
              </button>
            </div>
          </div>
        </div>
      )}

      {receipt && <ReceiptModal receipt={receipt} settings={settings} onClose={() => setReceipt(null)} />}
    </div>
  )
}

function ReceiptModal({ receipt, settings, onClose }) {
  const subtotal = receipt.items.reduce((s, i) => s + i.unitPrice * i.qty, 0)
  const [sharing, setSharing] = useState(false)
  const RECEIPT_WIDTH = 210
  const orderNo = String(receipt.order_number || receipt.id.slice(0, 8)).padStart(7, '0')

  async function captureReceiptImage() {
    const html2canvas = await loadHtml2Canvas()
    const el = document.getElementById('thermal-receipt')
    const canvas = await html2canvas(el, { scale: 3, backgroundColor: '#ffffff', useCORS: true, logging: false })
    return new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
  }

  // General share sheet (Email, Save to Photos, etc.)
  async function handleShareImage() {
    setSharing(true)
    try {
      const blob = await captureReceiptImage()
      const file = new File([blob], `receipt-${orderNo}.png`, { type: 'image/png' })
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: `Nota ${settings?.business_name || 'Nail Salon'}`,
          text: `Nota untuk ${receipt.customerName}`,
        })
      } else {
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url; a.download = `receipt-${orderNo}.png`; a.click()
        URL.revokeObjectURL(url)
      }
    } catch (e) {
      if (e.name !== 'AbortError') alert('Could not share: ' + e.message)
    }
    setSharing(false)
  }

  async function handleSaveImage() {
    setSharing(true)
    try {
      const blob = await captureReceiptImage()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `receipt-${orderNo}.png`; a.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      alert('Could not save image: ' + e.message)
    }
    setSharing(false)
  }

  // Indonesian phone to WhatsApp international format: 08xx -> 628xx
  function toWaPhone(raw) {
    if (!raw) return ''
    const digits = raw.replace(/\D/g, '')
    if (digits.startsWith('62')) return digits
    if (digits.startsWith('0')) return '62' + digits.slice(1)
    return digits
  }

  async function handleWhatsAppImage() {
    setSharing(true)
    try {
      const blob = await captureReceiptImage()
      const filename = `nota-${orderNo}.png`
      const file = new File([blob], filename, { type: 'image/png' })
      const waPhone = toWaPhone(receipt.customerPhone)
      const waUrl = waPhone ? `https://wa.me/${waPhone}` : `https://wa.me/`

      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: `Nota ${settings?.business_name || 'Nail Salon'}`,
          text: `Nota ${orderNo} untuk ${receipt.customerName}`,
        })
      } else {
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url; a.download = filename; a.click()
        URL.revokeObjectURL(url)
        setTimeout(() => window.open(waUrl, '_blank'), 800)
        alert('Gambar nota tersimpan ke Downloads.\nWhatsApp akan terbuka, lampirkan gambarnya.')
      }
    } catch (e) {
      if (e.name !== 'AbortError') alert('Could not share: ' + e.message)
    }
    setSharing(false)
  }

  function buildText() {
    const L = []
    L.push('*' + (settings?.business_name || 'Nail Salon') + '*')
    if (settings?.address) L.push(settings.address)
    if (settings?.phone) L.push(settings.phone)
    L.push(''); L.push('No: ' + orderNo)
    L.push('Tgl: ' + format(receipt.createdAt, 'dd/MM/yyyy HH:mm'))
    L.push('Pelanggan: ' + receipt.customerName); L.push('')
    receipt.items.forEach(i => {
      L.push(i.name)
      L.push('  ' + i.qty + ' x Rp ' + i.unitPrice.toLocaleString('id-ID') + ' = Rp ' + (i.unitPrice * i.qty).toLocaleString('id-ID'))
    })
    L.push('')
    L.push('Subtotal: Rp ' + subtotal.toLocaleString('id-ID'))
    if (receipt.discount_amount > 0) L.push('Diskon' + (receipt.discountPct > 0 ? ' (' + receipt.discountPct + '%)' : '') + ': -Rp ' + Number(receipt.discount_amount).toLocaleString('id-ID'))
    if (receipt.discount_amount > 0 && receipt.discountNote) L.push('Ket. diskon: ' + receipt.discountNote)
    if (receipt.tax_amount > 0) L.push('Pajak: Rp ' + Number(receipt.tax_amount).toLocaleString('id-ID'))
    L.push('*TOTAL: Rp ' + Number(receipt.total_amount).toLocaleString('id-ID') + '*')
    if (receipt.tipRows && receipt.tipRows.length > 0) {
      receipt.tipRows.forEach(t => L.push('Tip ' + t.name + ': Rp ' + Number(t.amount).toLocaleString('id-ID')))
      L.push('*Total Dibayar: Rp ' + (Number(receipt.total_amount) + Number(receipt.tip_amount || 0)).toLocaleString('id-ID') + '*')
    }
    L.push(''); L.push('Bayar: ' + receipt.payment_method.toUpperCase())
    if (settings?.receipt_footer) { L.push(''); L.push(settings.receipt_footer) }
    return L.join('\n')
  }

  function handleWhatsAppText() {
    const text = encodeURIComponent(buildText())
    const phone = toWaPhone(receipt.customerPhone)
    window.open(phone ? `https://wa.me/${phone}?text=${text}` : `https://wa.me/?text=${text}`, '_blank')
  }

  const receiptEl = (
    <div id="thermal-receipt" style={{
      width: RECEIPT_WIDTH, fontFamily: "'Courier New', Courier, monospace", fontSize: 11,
      color: '#111', background: 'white', padding: '10px 6px', lineHeight: 1.55,
    }}>
      <div style={{ textAlign: 'center', marginBottom: 6 }}>
        <div style={{ fontWeight: 700, fontSize: 14 }}>{settings?.business_name || 'Nail Salon'}</div>
        {settings?.address && <div style={{ fontSize: 10 }}>{settings.address}</div>}
        {settings?.phone && <div style={{ fontSize: 10 }}>{settings.phone}</div>}
        {settings?.instagram_handle && <div style={{ fontSize: 10 }}>@{settings.instagram_handle}</div>}
        {settings?.receipt_header && <div style={{ fontSize: 10, marginTop: 3 }}>{settings.receipt_header}</div>}
      </div>
      <div style={{ borderTop: '1px dashed #000', margin: '4px 0' }} />
      <div style={{ fontSize: 10, marginBottom: 4 }}>
        <div>No : {orderNo}</div>
        <div>Tgl: {format(receipt.createdAt, 'dd/MM/yy HH:mm')}</div>
        <div>Customer: {receipt.customerName}</div>
        <div>Nail Tech: {receipt.cashierName}</div>
      </div>
      <div style={{ borderTop: '1px dashed #000', margin: '4px 0' }} />
      {receipt.items.map((item, idx) => (
        <div key={idx} style={{ marginBottom: 5 }}>
          <div style={{ fontWeight: 600, fontSize: 11 }}>{item.name}</div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11 }}>
            <span style={{ color: '#555' }}>{item.qty} x Rp {item.unitPrice.toLocaleString('id-ID')}</span>
            <span>Rp {(item.unitPrice * item.qty).toLocaleString('id-ID')}</span>
          </div>
        </div>
      ))}
      <div style={{ borderTop: '1px dashed #000', margin: '4px 0' }} />
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 2 }}><span>Subtotal</span><span>Rp {subtotal.toLocaleString('id-ID')}</span></div>
      {receipt.discount_amount > 0 && <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 2 }}><span>Diskon{receipt.discountPct > 0 ? ` (${receipt.discountPct}%)` : ''}</span><span>-Rp {Number(receipt.discount_amount).toLocaleString('id-ID')}</span></div>}
      {receipt.discount_amount > 0 && receipt.discountNote && <div style={{ fontSize: 10, color: '#444', fontStyle: 'italic', marginBottom: 3 }}>Ket: {receipt.discountNote}</div>}
      {receipt.tax_amount > 0 && <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 2 }}><span>Pajak</span><span>Rp {Number(receipt.tax_amount).toLocaleString('id-ID')}</span></div>}
      <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, fontSize: 13, marginTop: 4, paddingTop: 4, borderTop: '1px solid #000' }}>
        <span>TOTAL</span><span>Rp {Number(receipt.total_amount).toLocaleString('id-ID')}</span>
      </div>
      {receipt.tipRows && receipt.tipRows.length > 0 && <>
        <div style={{ borderTop: '1px dashed #000', margin: '4px 0' }} />
        {receipt.tipRows.map((t, i) => (
          <div key={i} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 2 }}>
            <span>Tip {t.name}</span><span>Rp {Number(t.amount).toLocaleString('id-ID')}</span>
          </div>
        ))}
        <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, fontSize: 11, marginTop: 2 }}>
          <span>Total Dibayar</span><span>Rp {(Number(receipt.total_amount) + Number(receipt.tip_amount || 0)).toLocaleString('id-ID')}</span>
        </div>
      </>}
      <div style={{ borderTop: '1px dashed #000', margin: '4px 0' }} />
      <div style={{ textAlign: 'center', fontSize: 10 }}>
        <div>Bayar: {receipt.payment_method.toUpperCase()}</div>
        {settings?.receipt_footer && <div style={{ marginTop: 3 }}>{settings.receipt_footer}</div>}
        <div style={{ marginTop: 5, fontWeight: 600 }}>*** Terima Kasih ***</div>
      </div>
    </div>
  )

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.65)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100, padding: 16 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'center', maxHeight: '90vh', overflowY: 'auto' }}>
        <div style={{ background: 'white', borderRadius: 10, padding: 8, boxShadow: '0 4px 32px rgba(0,0,0,0.4)' }}>
          {receiptEl}
        </div>

        {receipt.proofCount > 0 && (
          <div style={{ fontSize: 12, color: '#bfe8c8' }}>📷 {receipt.proofCount} proof photo{receipt.proofCount > 1 ? 's' : ''} saved with this sale</div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, width: RECEIPT_WIDTH + 16 }}>
          <button onClick={handleWhatsAppImage} disabled={sharing}
            style={{ background: '#25d366', color: 'white', border: 'none', borderRadius: 9, fontWeight: 700, fontSize: 13, padding: '13px 8px', cursor: 'pointer', opacity: sharing ? 0.7 : 1, gridColumn: '1/-1' }}>
            {sharing ? 'Menyiapkan...' : '📲 Kirim ke WhatsApp'}
          </button>
          {receipt.customerPhone
            ? <div style={{ gridColumn: '1/-1', fontSize: 11, color: '#adf', textAlign: 'center', marginTop: -4 }}>→ {receipt.customerName} ({receipt.customerPhone})</div>
            : <div style={{ gridColumn: '1/-1', fontSize: 11, color: '#ffd', textAlign: 'center', marginTop: -4 }}>Walk-in, no customer phone saved</div>
          }
          <button onClick={handleShareImage} disabled={sharing}
            style={{ background: 'var(--rose)', color: 'white', border: 'none', borderRadius: 9, fontWeight: 600, fontSize: 13, padding: '11px 8px', cursor: 'pointer' }}>
            📤 Share Image
          </button>
          <button onClick={handleSaveImage} disabled={sharing}
            style={{ background: 'white', border: 'none', borderRadius: 9, fontWeight: 600, fontSize: 13, padding: '11px 8px', cursor: 'pointer' }}>
            💾 Save Image
          </button>
          <button onClick={handleWhatsAppText}
            style={{ background: 'white', border: 'none', borderRadius: 9, fontWeight: 600, fontSize: 13, padding: '11px 8px', cursor: 'pointer', gridColumn: '1/-1' }}>
            💬 WA Text Only
          </button>
        </div>

        <button onClick={onClose}
          style={{ width: RECEIPT_WIDTH + 16, padding: '11px', background: 'rgba(255,255,255,0.15)', color: 'white', border: 'none', borderRadius: 9, fontWeight: 600, fontSize: 13, cursor: 'pointer' }}>
          Close
        </button>
      </div>
    </div>
  )
}
