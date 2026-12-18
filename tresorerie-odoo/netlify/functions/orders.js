// netlify/functions/orders.js
// Onglet « Commandes en cours » : produits finis (projets Odoo) + négoce (commandes équipe Négoce)

const { xmlrpcCall, odooSearch, delay, respond, corsHeaders } = require('./_odoo');

const PF_TAG = 'Produits finis';
const NEGOCE_TEAM = 'Négoce';
const DONE_STATES = ['1_done', '1_canceled'];
const SO_REF = /\bS\d{4,6}\b/;

// Ne demande que les champs qui existent dans cette instance (modules installés variables)
const availableFields = async (ctx, model, wanted) => {
  try {
    const all = await xmlrpcCall(ctx.host, '/xmlrpc/2/object', 'execute_kw', [
      ctx.db, ctx.uid, ctx.key, model, 'fields_get', [], { attributes: ['type'] }
    ]);
    return wanted.filter(f => all && f in all);
  } catch { return wanted.filter(f => ['name', 'id'].includes(f)); }
};

const m2oName = v => (Array.isArray(v) ? v[1] : null);
const m2oId = v => (Array.isArray(v) ? v[0] : null);
const day = v => (v ? String(v).slice(0, 10) : null);
const today = () => new Date().toISOString().slice(0, 10);

// ── Logique pure (testable sans Odoo)
const buildProduitsFinis = ({ projects, tasks, soById }) => {
  const t0 = today();
  return projects
    .filter(p => !/^MOD[EÈ]LE/i.test(p.name || ''))
    .map(p => {
      const pt = tasks
        .filter(t => m2oId(t.project_id) === p.id)
        .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id - b.id);
      const done = pt.filter(t => DONE_STATES.includes(t.state));
      const next = pt.find(t => !DONE_STATES.includes(t.state)) || null;
      if (pt.length && !next) return null; // toutes les étapes terminées → plus en cours

      const soId = m2oId(p.sale_order_id) || (p._soFromName && p._soFromName.id) || null;
      const so = soId ? soById[soId] : null;
      const nextDeadline = next ? day(next.date_deadline) : null;
      const deliveryDate = day(so && so.commitment_date) || day(p.date);
      const late = (nextDeadline && nextDeadline < t0) || (deliveryDate && deliveryDate < t0 && so && so.delivery_status !== 'full');

      return {
        kind: 'pf',
        projectId: p.id,
        project: p.name,
        client: m2oName(p.partner_id) || (so && m2oName(so.partner_id)) || null,
        company: m2oName(p.company_id),
        steps: pt.map(t => ({ name: t.name.trim(), done: DONE_STATES.includes(t.state), deadline: day(t.date_deadline) })),
        progress: pt.length ? done.length / pt.length : 0,
        nextStep: next ? next.name.trim() : 'Aucune étape définie',
        nextDeadline,
        deliveryDate,
        soId: so ? so.id : null,
        soName: so ? so.name : null,
        amount: so ? so.amount_untaxed || 0 : null,
        margin: so && typeof so.margin === 'number' ? so.margin : null,
        invoiceStatus: so ? so.invoice_status : null,
        late: !!late,
      };
    })
    .filter(Boolean)
    .sort((a, b) => (b.late - a.late) || (a.nextDeadline || '9999').localeCompare(b.nextDeadline || '9999'));
};

const negoceAction = ({ so, pos }) => {
  const confirmed = pos.filter(p => ['purchase', 'done'].includes(p.state));
  const drafts = pos.filter(p => ['draft', 'sent', 'to approve'].includes(p.state));
  const delivered = so.delivery_status === 'full';
  if (!pos.length && !delivered) return { action: 'Passer la commande fournisseur', level: 'red' };
  if (!confirmed.length && drafts.length && !delivered) return { action: 'Confirmer la commande fournisseur', level: 'amber' };
  const receivedAll = confirmed.length && confirmed.every(p => !p.receipt_status || p.receipt_status === 'full');
  if (!delivered && !receivedAll) return { action: 'Suivre la réception fournisseur', level: 'blue' };
  if (!delivered) return { action: 'Expédier au client', level: 'amber' };
  if (so.invoice_status === 'to invoice') return { action: 'Facturer le client', level: 'red' };
  return null; // livré et facturé → plus en cours
};

const buildNegoce = ({ orders, posBySo }) => {
  const t0 = today();
  return orders
    .map(so => {
      const pos = posBySo[so.id] || [];
      const na = negoceAction({ so, pos });
      if (!na) return null;
      const deliveryDate = day(so.commitment_date);
      const late = !!(deliveryDate && deliveryDate < t0 && so.delivery_status !== 'full');
      return {
        kind: 'negoce',
        soId: so.id,
        soName: so.name,
        client: m2oName(so.partner_id),
        company: m2oName(so.company_id),
        dateOrder: day(so.date_order),
        deliveryDate,
        deliveryStatus: so.delivery_status || null,
        invoiceStatus: so.invoice_status,
        pos: pos.map(p => ({ id: p.id, name: p.name, supplier: m2oName(p.partner_id), state: p.state, receipt: p.receipt_status || null })),
        amount: so.amount_untaxed || 0,
        margin: typeof so.margin === 'number' ? so.margin : null,
        nextStep: na.action,
        level: na.level,
        late,
      };
    })
    .filter(Boolean)
    .sort((a, b) => (b.late - a.late) || (a.deliveryDate || '9999').localeCompare(b.deliveryDate || '9999'));
};

exports.buildProduitsFinis = buildProduitsFinis;
exports.buildNegoce = buildNegoce;

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers: corsHeaders, body: '' };
  if (event.httpMethod !== 'POST') return respond(405, { error: 'Method not allowed' });

  try {
    const { odooUrl, db, uid, apiKey, companyId } = JSON.parse(event.body);
    const ctx = { host: odooUrl, db, uid, key: apiKey };
    const search = (model, domain, fields, limit) => odooSearch(odooUrl, db, uid, apiKey, model, domain, fields, limit);
    const companyFilter = companyId ? [['company_id', '=', companyId]] : [];
    const warnings = [];

    const soFields = await availableFields(ctx, 'sale.order',
      ['name', 'partner_id', 'company_id', 'date_order', 'commitment_date', 'amount_untaxed', 'invoice_status', 'delivery_status', 'margin', 'team_id', 'state']);
    await delay(150);
    const projFields = await availableFields(ctx, 'project.project',
      ['name', 'partner_id', 'company_id', 'sale_order_id', 'date', 'tag_ids']);
    await delay(150);

    // ── PRODUITS FINIS : projets étiquetés « Produits finis »
    const projects = await search('project.project', [['tag_ids.name', '=', PF_TAG], ...companyFilter], projFields, 200);
    await delay(150);
    let tasks = [];
    if (projects.length) {
      tasks = await search('project.task', [['project_id', 'in', projects.map(p => p.id)], ['parent_id', '=', false]],
        ['name', 'project_id', 'state', 'sequence', 'date_deadline'], 2000);
      await delay(150);
    }
    // Lien projet → commande client : champ sale_order_id, sinon référence S0xxxx dans le nom du projet
    const soNames = [...new Set(projects.map(p => (!m2oId(p.sale_order_id) && (p.name || '').match(SO_REF)) ? p.name.match(SO_REF)[0] : null).filter(Boolean))];
    const soIds = [...new Set(projects.map(p => m2oId(p.sale_order_id)).filter(Boolean))];
    let pfOrders = [];
    if (soIds.length || soNames.length) {
      const dom = soIds.length && soNames.length
        ? ['|', ['id', 'in', soIds], ['name', 'in', soNames]]
        : soIds.length ? [['id', 'in', soIds]] : [['name', 'in', soNames]];
      pfOrders = await search('sale.order', dom, soFields, 500);
      await delay(150);
    }
    const soById = Object.fromEntries(pfOrders.map(o => [o.id, o]));
    projects.forEach(p => {
      const ref = (p.name || '').match(SO_REF);
      if (ref) p._soFromName = pfOrders.find(o => o.name === ref[0]) || null;
    });

    // ── NÉGOCE : commandes confirmées de l'équipe Négoce (18 derniers mois)
    const since = new Date(); since.setMonth(since.getMonth() - 18);
    const negoceOrders = await search('sale.order',
      [['state', '=', 'sale'], ['team_id.name', 'ilike', NEGOCE_TEAM], ['date_order', '>=', since.toISOString().slice(0, 10)], ...companyFilter],
      soFields, 300);
    await delay(150);

    // Commandes fournisseurs liées : via les lignes d'achat (sale_order_id) puis via l'origine
    const posBySo = {};
    if (negoceOrders.length) {
      const polFields = await availableFields(ctx, 'purchase.order.line', ['order_id', 'sale_order_id']);
      await delay(150);
      const poFields = ['name', 'partner_id', 'state', 'origin', 'receipt_status'];
      const linkedPoIds = new Map(); // poId → Set(soId)
      if (polFields.includes('sale_order_id')) {
        const lines = await search('purchase.order.line', [['sale_order_id', 'in', negoceOrders.map(o => o.id)]], polFields, 2000);
        await delay(150);
        lines.forEach(l => {
          const po = m2oId(l.order_id), so = m2oId(l.sale_order_id);
          if (po && so) { if (!linkedPoIds.has(po)) linkedPoIds.set(po, new Set()); linkedPoIds.get(po).add(so); }
        });
      }
      const originDom = negoceOrders.map(o => ['origin', 'ilike', o.name]);
      const orDom = [...Array(Math.max(originDom.length - 1, 0)).fill('|'), ...originDom];
      const idDom = linkedPoIds.size ? [['id', 'in', [...linkedPoIds.keys()]]] : [];
      const poDomain = idDom.length ? ['|', ...idDom, ...orDom] : orDom;
      const pos = await search('purchase.order', [...poDomain, ['state', '!=', 'cancel']], poFields, 500);
      pos.forEach(po => {
        const sos = new Set(linkedPoIds.get(po.id) || []);
        negoceOrders.forEach(o => { if ((po.origin || '').includes(o.name)) sos.add(o.id); });
        sos.forEach(id => { (posBySo[id] = posBySo[id] || []).push(po); });
      });
    }

    if (!soFields.includes('delivery_status')) warnings.push('Statut de livraison indisponible sur cette instance.');
    if (!soFields.includes('margin')) warnings.push('Module Marges non installé : colonne marge vide.');

    return respond(200, {
      produitsFinis: buildProduitsFinis({ projects, tasks, soById }),
      negoce: buildNegoce({ orders: negoceOrders, posBySo }),
      warnings,
    });
  } catch (e) {
    return respond(502, { error: e.message });
  }
};
