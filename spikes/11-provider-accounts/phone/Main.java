package com.example.catchreturn;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;

/** An app with nothing but a listener on localhost: does it still hear the browser once the browser is in front? */
public class Main extends Activity {
	@Override
	protected void onCreate(Bundle state) {
		super.onCreate(state);
		listen("127.0.0.1");
		listen("::1");
		String url = getIntent().getStringExtra("url");
		if (url != null) startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
	}

	private void listen(String host) {
		new Thread(() -> {
			try (ServerSocket server = new ServerSocket(54545, 4, InetAddress.getByName(host))) {
				while (true) {
					try (Socket socket = server.accept()) {
						String line = new BufferedReader(new InputStreamReader(socket.getInputStream())).readLine();
						Log.i("CATCH", host + " " + line);
						socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\ncaught".getBytes());
					}
				}
			} catch (IOException error) {
				Log.i("CATCH", host + " failed " + error);
			}
		}).start();
	}
}
