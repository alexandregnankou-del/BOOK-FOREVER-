import express from 'express';
import { db, getSettings } from '../db.mjs';
import { requireAdmin } from '../auth.mjs';

/* ---------------------------------------------------------------------------
   v56 — Plateforme multi-auteurs : la part des auteurs.
   La candidature et l'atelier d'écriture existaient déjà (routes /api/me/author
   et /api/me/drafts). Ce module ajoute ce qui manquait : le registre des parts
   dues sur chaque vente, et les versements.

   Le compte auteur est un utilisateur (users.author_status = 'approved'),
   auquel un roman est rattaché par books.owner_id.
--------------------------------------------------------------------------- */

const adminRoyalties = express.Router();

function partDe(user, reglages) {
  const propre = user.author_share;
  if (propre !== null && propre !== undefined && Number.isFinite(Number(propre))) {
    return Math.max(0, Math.min(90, Number(propre)));
  }
  return Math.max(0, Math.min(90, Number(reglages.authorShare) || 60));
}

/* ---------- tableau des parts, par auteur ---------- */

adminRoyalties.get('/royalties', requireAdmin, (req, res) => {
  const lignes = db
    .prepare(
      `SELECT u.id AS user_id, u.pen_name, u.name, u.email, u.author_share,
              COALESCE(SUM(e.amount_xof),0) AS brut,
              COALESCE(SUM(CASE WHEN e.status = 'due' THEN e.author_amount END),0) AS due,
              COALESCE(SUM(CASE WHEN e.status = 'paid' THEN e.author_amount END),0) AS paid,
              COUNT(e.id) AS ventes
         FROM users u
         JOIN author_earnings e ON e.user_id = u.id
        GROUP BY u.id
        ORDER BY due DESC, ventes DESC`,
    )
    .all();

  const reglages = getSettings();
  res.json({
    defaultShare: Number(reglages.authorShare) || 60,
    authors: lignes.map((l) => ({
      userId: l.user_id,
      penName: l.pen_name || l.name || l.email,
      email: l.email,
      sharePercent: l.author_share !== null && l.author_share !== undefined ? l.author_share : null,
      effectiveShare: partDe(l, reglages),
      gross: l.brut,
      due: l.due,
      paid: l.paid,
      sales: l.ventes,
    })),
  });
});

/* ---------- détail des ventes d'un auteur ---------- */

adminRoyalties.get('/authors/:userId/royalties', requireAdmin, (req, res) => {
  const userId = Number(req.params.userId);
  const lignes = db
    .prepare(
      `SELECT e.id, e.created_at, e.amount_xof, e.share_percent, e.author_amount,
              e.status, e.paid_at, e.payout_ref,
              o.reference, o.method,
              b.title AS book_title, c.number AS chapter_number
         FROM author_earnings e
         JOIN orders o ON o.id = e.order_id
         JOIN books b ON b.id = e.book_id
         LEFT JOIN chapters c ON c.id = o.chapter_id
        WHERE e.user_id = ?
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT 200`,
    )
    .all(userId);
  res.json({ earnings: lignes });
});

/* ---------- rattacher un roman à un auteur ---------- */

adminRoyalties.patch('/books/:id/author', requireAdmin, (req, res) => {
  const book = db.prepare('SELECT * FROM books WHERE id = ?').get(Number(req.params.id));
  if (!book) return res.status(404).json({ error: 'Roman introuvable.' });

  const brut = req.body?.userId;
  if (brut === null || brut === '' || brut === undefined) {
    db.prepare('UPDATE books SET owner_id = NULL WHERE id = ?').run(book.id);
    return res.json({ ok: true, ownerId: null });
  }

  const auteur = db
    .prepare('SELECT id, pen_name, name, email, author_status FROM users WHERE id = ?')
    .get(Number(brut));
  if (!auteur) return res.status(404).json({ error: 'Compte introuvable.' });
  if (auteur.author_status !== 'approved') {
    return res.status(409).json({ error: 'Ce compte n’est pas encore approuvé comme auteur.' });
  }

  const plume = auteur.pen_name || auteur.name || 'Auteur';
  db.prepare('UPDATE books SET owner_id = ?, author = ? WHERE id = ?').run(auteur.id, plume, book.id);
  res.json({ ok: true, ownerId: auteur.id, penName: plume });
});

/* ---------- versement des parts dues ---------- */

adminRoyalties.post('/authors/:userId/payout', requireAdmin, (req, res) => {
  const userId = Number(req.params.userId);
  const auteur = db.prepare('SELECT id, pen_name, name FROM users WHERE id = ?').get(userId);
  if (!auteur) return res.status(404).json({ error: 'Compte introuvable.' });

  const montant = Math.round(Number(req.body?.amountXof));
  if (!Number.isFinite(montant) || montant <= 0) {
    return res.status(400).json({ error: 'Montant invalide.' });
  }

  const due = db
    .prepare("SELECT COALESCE(SUM(author_amount),0) AS n FROM author_earnings WHERE user_id = ? AND status = 'due'")
    .get(userId).n;
  if (due <= 0) return res.status(409).json({ error: 'Aucune part due pour cet auteur.' });
  if (montant > due) return res.status(409).json({ error: `Le solde dû est de ${due} FCFA.` });

  /* FIFO : on solde les ventes de la plus ancienne à la plus récente, et on
     s'arrête dès que le versement ne couvre plus la vente suivante. */
  const regler = db.transaction(() => {
    db.prepare('INSERT INTO author_payouts (user_id, amount_xof, method, reference, note) VALUES (?,?,?,?,?)').run(
      userId,
      montant,
      String(req.body?.method || 'wave').slice(0, 40),
      String(req.body?.reference || '').slice(0, 120),
      String(req.body?.note || '').slice(0, 400),
    );

    let reste = montant;
    const lignes = db
      .prepare("SELECT id, author_amount FROM author_earnings WHERE user_id = ? AND status = 'due' ORDER BY created_at, id")
      .all(userId);
    const marquer = db.prepare(
      "UPDATE author_earnings SET status = 'paid', paid_at = CURRENT_TIMESTAMP, payout_ref = ? WHERE id = ?",
    );
    const ref = String(req.body?.reference || '');
    for (const l of lignes) {
      if (l.author_amount > reste) break;
      marquer.run(ref, l.id);
      reste -= l.author_amount;
    }
    return reste;
  });

  const reste = regler();
  const apres = db
    .prepare("SELECT COALESCE(SUM(author_amount),0) AS n FROM author_earnings WHERE user_id = ? AND status = 'due'")
    .get(userId).n;

  res.json({ ok: true, reste: apres, nonAffecte: Math.max(0, reste) });
});

export { adminRoyalties };
