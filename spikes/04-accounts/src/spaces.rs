//! Spaces, who is in them, invites, and one kind of content. The database decides what is visible, not these queries.

use crate::*;
use axum::extract::Path;
use serde::Deserialize;

pub async fn list(State(server): Shared, me: Who) -> Answer {
    let mut tx = seen_by(&server, me.account).await?;
    let rows: Vec<(Uuid, String, String, String)> =
        sqlx::query_as("select id, kind, name, my_role(id) from space order by kind, name")
            .fetch_all(&mut *tx)
            .await?;
    Ok(Json(rows.into_iter().map(|(id, kind, name, role)| json!({ "id": id, "kind": kind, "name": name, "role": role })).collect()))
}

#[derive(Deserialize)]
pub struct Named {
    name: String,
}
pub async fn make(State(server): Shared, Person(me): Person, Json(body): Json<Named>) -> Answer {
    let id = Uuid::new_v4();
    let mut tx = server.gate.begin().await?;
    sqlx::query("insert into space (id, kind, name) values ($1, 'team', $2)")
        .bind(id)
        .bind(body.name)
        .execute(&mut *tx)
        .await?;
    sqlx::query("insert into membership (space_id, account_id, role) values ($1, $2, 'owner')")
        .bind(id)
        .bind(me.account)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "id": id })))
}

/// The database refuses a row its rules do not allow with this code.
fn refused(e: sqlx::Error) -> Fail {
    match e.as_database_error().and_then(|d| d.code()) {
        Some(code) if code == "42501" => no(StatusCode::FORBIDDEN, "you cannot do this here"),
        _ => e.into(),
    }
}

#[derive(Deserialize)]
pub struct NewInvite {
    email: String,
    role: String,
}
pub async fn invite(
    State(server): Shared,
    Person(me): Person,
    Path(space): Path<Uuid>,
    Json(body): Json<NewInvite>,
) -> Answer {
    if !matches!(body.role.as_str(), "admin" | "member" | "guest") || !body.email.contains('@') {
        return Err(no(
            StatusCode::BAD_REQUEST,
            "an address and a role are needed",
        ));
    }
    let (token, hash) = secret();
    let mut tx = seen_by(&server, me.account).await?;
    sqlx::query("insert into invite (id, space_id, email, role, token, made_by) values ($1, $2, $3, $4, $5, $6)").bind(Uuid::new_v4()).bind(space).bind(&body.email).bind(body.role).bind(hash).bind(me.account).execute(&mut *tx).await.map_err(refused)?;
    tx.commit().await?;
    // Only the mailbox gets the link. Whoever invites could otherwise open an account with somebody else's address.
    println!("MAIL {} {token}", body.email);
    Ok(Json(json!({ "sent": true })))
}

const GONE: Fail = no(StatusCode::GONE, "this invite is no longer valid");
pub async fn look(State(server): Shared, Path(token): Path<String>) -> Answer {
    let row: Option<(String, Option<String>, Option<String>)> = sqlx::query_as("select i.email, s.name, a.name from invite i left join space s on s.id = i.space_id left join account a on a.id = i.made_by where i.token = $1 and i.used_at is null and i.expires_at > now()").bind(hash(&token)).fetch_optional(&server.gate).await?;
    let (email, space, by) = row.ok_or(GONE)?;
    Ok(Json(json!({ "email": email, "space": space, "by": by })))
}

pub struct Claimed {
    pub id: Uuid,
    pub email: String,
    space: Option<Uuid>,
    role: String,
}
/// Takes an invite. Two people at the same moment: one gets it. With an account, only if it was meant for its address.
pub async fn claim(
    tx: &mut Transaction<'static, Postgres>,
    token: &str,
    account: Option<Uuid>,
) -> Answer<Claimed> {
    let row: Option<(Uuid, String, Option<Uuid>, String)> = sqlx::query_as("update invite set used_at = now() where token = $1 and used_at is null and expires_at > now() returning id, email, space_id, role").bind(hash(token)).fetch_optional(&mut **tx).await?;
    let (id, email, space, role) = row.ok_or(GONE)?;
    if let Some(account) = account {
        let same: (bool,) =
            sqlx::query_as("select lower(email) = lower($1) from account where id = $2")
                .bind(&email)
                .bind(account)
                .fetch_one(&mut **tx)
                .await?;
        if !same.0 {
            return Err(no(
                StatusCode::FORBIDDEN,
                "this invite is for another address",
            ));
        }
    }
    Ok(Claimed {
        id,
        email,
        space,
        role,
    })
}
impl Claimed {
    pub async fn join(self, tx: &mut Transaction<'static, Postgres>, account: Uuid) -> Answer<()> {
        sqlx::query("update invite set used_by = $1 where id = $2")
            .bind(account)
            .bind(self.id)
            .execute(&mut **tx)
            .await?;
        if let Some(space) = self.space {
            // Somebody already inside keeps the role they have.
            sqlx::query("insert into membership (space_id, account_id, role) values ($1, $2, $3) on conflict do nothing").bind(space).bind(account).bind(self.role).execute(&mut **tx).await?;
        }
        Ok(())
    }
}
pub async fn accept(
    State(server): Shared,
    Person(me): Person,
    Path(token): Path<String>,
) -> Answer {
    let mut tx = server.gate.begin().await?;
    claim(&mut tx, &token, Some(me.account))
        .await?
        .join(&mut tx, me.account)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "joined": true })))
}

pub async fn remove(
    State(server): Shared,
    Person(me): Person,
    Path((space, account)): Path<(Uuid, Uuid)>,
) -> Answer {
    let mut tx = seen_by(&server, me.account).await?;
    let done = sqlx::query("delete from membership where space_id = $1 and account_id = $2")
        .bind(space)
        .bind(account)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if done.rows_affected() == 0 {
        Err(no(StatusCode::FORBIDDEN, "you cannot do this here"))
    } else {
        Ok(Json(json!({ "removed": true })))
    }
}

/// No condition on the space in the rows: with a mistake here nothing leaks, the database already chose.
pub async fn notes(State(server): Shared, me: Who, Path(space): Path<Uuid>) -> Answer {
    let mut tx = seen_by(&server, me.account).await?;
    let rows: Vec<(Uuid, String)> = sqlx::query_as("select space_id, text from note order by text")
        .fetch_all(&mut *tx)
        .await?;
    Ok(Json(
        json!({ "here": rows.iter().filter(|r| r.0 == space).map(|r| &r.1).collect::<Vec<_>>(), "all": rows.iter().map(|r| &r.1).collect::<Vec<_>>() }),
    ))
}
#[derive(Deserialize)]
pub struct NewNote {
    text: String,
    #[serde(default)]
    opened: bool,
}
pub async fn write(
    State(server): Shared,
    me: Who,
    Path(space): Path<Uuid>,
    Json(body): Json<NewNote>,
) -> Answer {
    let mut tx = seen_by(&server, me.account).await?;
    sqlx::query(
        "insert into note (id, space_id, author, text, opened) values ($1, $2, $3, $4, $5)",
    )
    .bind(Uuid::new_v4())
    .bind(space)
    .bind(me.account)
    .bind(body.text)
    .bind(body.opened)
    .execute(&mut *tx)
    .await
    .map_err(refused)?;
    tx.commit().await?;
    Ok(Json(json!({ "written": true })))
}
