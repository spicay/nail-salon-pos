import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabaseClient'

const BLANK = { full_name: '', phone: '', instagram: '', email: '', notes: '' }

// Accepts "@name", "name" or a pasted profile link, and returns just the username
function cleanInstagram(raw) {
  let v = (raw || '').trim()
  v = v.replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/[/?#].*$/, '')
  return v.replace(/^@+/, '').trim()
}
function isValidInstagram(v) {
  return v === '' || /^[A-Za-z0-9._]{1,30}$/.test(v)
}

export default function Customers() {
  const [list, setList] = useState([])
  const [search, setSearch] = useState('')
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState(null) // the customer being edited, or null when adding a new one
  const [form, setForm] = useState(BLANK)
  const [saving, setSaving] = useState(false)

  useEffect(() => { load() }, [])

  async function load() {
    const { data, error } = await supabase.from('customers').select('*').order('full_name')
    if (error) console.error('customers load error:', error)
    setList(data || [])
  }

  function openNew() {
    setEditing(null); setForm(BLANK); setShowForm(true)
  }

  function openEdit(c) {
    setEditing(c)
    setForm({
      full_name: c.full_name || '', phone: c.phone || '', instagram: c.instagram || '',
      email: c.email || '', notes: c.notes || ''
    })
    setShowForm(true)
  }

  async function save() {
    const name = form.full_name.trim()
    if (!name) { alert('Name is required'); return }
    const ig = cleanInstagram(form.instagram)
    if (!isValidInstagram(ig)) {
      alert('The Instagram username can only use letters, numbers, dots and underscores (max 30 characters).')
      return
    }
    const payload = {
      full_name: name,
      phone: form.phone.trim() || null,
      email: form.email.trim() || null,
      notes: form.notes.trim() || null,
    }
    // only touch the Instagram column when it is used, so everything else keeps working before migration_7.sql is run
    if (ig || editing?.instagram) payload.instagram = ig || null

    setSaving(true)
    const { error } = editing
      ? await supabase.from('customers').update(payload).eq('id', editing.id)
      : await supabase.from('customers').insert(payload)
    setSaving(false)
    if (error) {
      alert(/instagram/i.test(error.message)
        ? 'Could not save: the Instagram column is missing. Please run migration_7.sql in Supabase first.'
        : error.message)
      return
    }
    setShowForm(false)
    load()
  }

  const q = search.trim().toLowerCase().replace(/^@/, '')
  const filtered = list.filter(c =>
    !q ||
    (c.full_name || '').toLowerCase().includes(q) ||
    (c.phone || '').includes(q) ||
    (c.instagram || '').toLowerCase().includes(q)
  )

  return (
    <div>
      <div className="page-header">
        <h1>Customers</h1>
        <button className="btn btn-accent" onClick={openNew}>+ Add Customer</button>
      </div>

      <input className="input" placeholder="Search by name, phone or Instagram..." style={{ width: 360, marginBottom: 18 }}
        value={search} onChange={e => setSearch(e.target.value)} />

      <div className="card">
        <table>
          <thead>
            <tr><th>Name</th><th>Phone</th><th>Instagram</th><th>Email</th><th>Loyalty Points</th><th>Notes</th><th></th></tr>
          </thead>
          <tbody>
            {filtered.map(c => (
              <tr key={c.id}>
                <td style={{ fontWeight: 600 }}>{c.full_name}</td>
                <td>{c.phone || '-'}</td>
                <td>
                  {c.instagram
                    ? <a href={`https://instagram.com/${c.instagram}`} target="_blank" rel="noopener noreferrer"
                        style={{ color: 'var(--rose)', fontWeight: 600, textDecoration: 'none' }}>@{c.instagram}</a>
                    : '-'}
                </td>
                <td>{c.email || '-'}</td>
                <td>{c.loyalty_points}</td>
                <td>{c.notes || '-'}</td>
                <td>
                  <button className="btn btn-ghost" style={{ minHeight: 32, padding: '4px 12px', fontSize: 13 }} onClick={() => openEdit(c)}>Edit</button>
                </td>
              </tr>
            ))}
            {filtered.length === 0 && (
              <tr><td colSpan={7} style={{ color: 'var(--muted)' }}>No customers found.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {showForm && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50 }}>
          <div className="card" style={{ width: 400, maxHeight: '90vh', overflowY: 'auto' }}>
            <h3 style={{ marginBottom: 16 }}>{editing ? 'Edit Customer' : 'Add Customer'}</h3>

            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Full Name</label>
            <input className="input" style={{ marginTop: 4, marginBottom: 10 }} value={form.full_name}
              onChange={e => setForm({ ...form, full_name: e.target.value })} />

            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Phone / WhatsApp</label>
            <input className="input" style={{ marginTop: 4, marginBottom: 10 }} placeholder="e.g. 0812..." value={form.phone}
              onChange={e => setForm({ ...form, phone: e.target.value })} />

            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Instagram account</label>
            <input className="input" style={{ marginTop: 4, marginBottom: 4 }} placeholder="e.g. nailedbyspica" value={form.instagram}
              autoCapitalize="none" autoCorrect="off"
              onChange={e => setForm({ ...form, instagram: e.target.value })} />
            <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10 }}>Without the @. You can also paste the profile link.</div>

            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Email</label>
            <input className="input" style={{ marginTop: 4, marginBottom: 10 }} value={form.email}
              onChange={e => setForm({ ...form, email: e.target.value })} />

            <label style={{ fontSize: 13, color: 'var(--muted)' }}>Notes (allergies, preferences...)</label>
            <textarea className="input" rows={2} style={{ marginTop: 4, marginBottom: 16 }} value={form.notes}
              onChange={e => setForm({ ...form, notes: e.target.value })} />

            <div style={{ display: 'flex', gap: 10 }}>
              <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => setShowForm(false)} disabled={saving}>Cancel</button>
              <button className="btn btn-accent" style={{ flex: 1 }} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
