//! An agent made and its look changed, as the app asks: by its person alone, and only into a look that can be drawn.

use crate::fresh::Fresh;
use crate::kit::{Device, Server, person};
use openidconnect::reqwest;
use serde_json::{Value, json};
use vera_protocol::ToDevice;

async fn ask(server: &Server, method: &str, path: &str, token: &str, body: Value) -> (u16, Value) {
    let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap();
    let answer = reqwest::Client::new()
        .request(method, format!("http://{}{path}", server.address))
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .unwrap();
    let status = answer.status().as_u16();
    let said = answer.text().await.unwrap();
    (status, serde_json::from_str(&said).unwrap_or(Value::Null))
}

/// The names and looks of the agents the next list of the team holds, once it holds `wanted`.
async fn team(device: &mut Device, wanted: impl Fn(&Value) -> bool) -> Value {
    let found = |message: &ToDevice| match message {
        ToDevice::Team { agents, .. } => {
            let agents = serde_json::to_value(agents).unwrap();
            wanted(&agents).then_some(agents)
        }
        _ => None,
    };
    device.until(found).await.0
}

#[tokio::test]
async fn an_agent_is_made_and_changed_by_its_person_and_nobody_else() {
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (_, luca) = person(&t, "Luca").await;
    let (_, sara) = person(&t, "Sara").await;
    let mut device = Device::connect(&server, &luca).await;

    let owl = json!({ "colour": "green", "character": "owl" });
    let new = json!({ "name": "Nina", "look": owl });
    let (status, made) = ask(&server, "POST", "/api/agents", &luca, new).await;
    assert_eq!(status, 200, "{made}");
    let id = made["id"].as_str().unwrap().to_owned();
    let listed = team(&mut device, |agents| agents.to_string().contains(&id)).await;
    assert_eq!(listed[0]["name"], "Nina");
    assert_eq!(listed[0]["look"], owl);

    let mark = json!({ "look": { "colour": "blue", "mark": "N" } });
    let path = format!("/api/agents/{id}/look");
    // Somebody else's agent is not there for them.
    let (status, _) = ask(&server, "PUT", &path, &sara, mark.clone()).await;
    assert_eq!(status, 404);
    // A look that could stop a screen is not kept.
    for wrong in [
        json!({ "colour": "blue", "mark": "Nina" }),
        json!({ "colour": "blue", "picture": "https://example.com/face.png" }),
        json!({ "colour": "blue", "picture": "data:image/jpeg;base64,/9j/wAALCP////8BAREA/9k=" }),
    ] {
        let body = json!({ "look": wrong });
        let (status, _) = ask(&server, "PUT", &path, &luca, body).await;
        assert_eq!(status, 403, "{wrong}");
        let new = json!({ "name": "Elia", "look": wrong });
        let (status, _) = ask(&server, "POST", "/api/agents", &luca, new).await;
        assert_eq!(status, 403, "{wrong}");
    }
    let (status, _) = ask(&server, "PUT", &path, &luca, mark.clone()).await;
    assert_eq!(status, 204);
    let listed = team(&mut device, |agents| agents.to_string().contains("\"N\"")).await;
    assert_eq!(listed[0]["look"], mark["look"]);
    assert_eq!(listed.as_array().unwrap().len(), 1);
}
