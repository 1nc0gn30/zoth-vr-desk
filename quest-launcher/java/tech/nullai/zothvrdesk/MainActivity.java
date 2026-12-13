package tech.nullai.zothvrdesk;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.util.TypedValue;
import android.view.Gravity;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

public class MainActivity extends Activity {
    private static final String PREFS = "zoth_spatial_desk_prefs";
    private static final String KEY_CUSTOM_URL = "custom_url";
    private static final String URL_WIFI = BuildConfig.DEFAULT_WIFI_URL;
    private static final String URL_TAILSCALE = BuildConfig.DEFAULT_TAILSCALE_URL;
    private static final String URL_USB = BuildConfig.DEFAULT_USB_URL;

    private EditText urlInput;
    private TextView statusLabel;

    private int dp(int v) {
        return (int) TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()
        );
    }

    private GradientDrawable box(int fillColor, int strokeColor, int radiusDp) {
        GradientDrawable gd = new GradientDrawable();
        gd.setColor(fillColor);
        gd.setCornerRadius(dp(radiusDp));
        gd.setStroke(dp(1), strokeColor);
        return gd;
    }

    private Button makeBtn(String label, int bg, int fg, int stroke) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(fg);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setBackground(box(bg, stroke, 12));
        b.setPadding(dp(18), dp(14), dp(18), dp(14));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        lp.topMargin = dp(10);
        b.setLayoutParams(lp);
        return b;
    }

    private void openInQuestBrowser(String rawUrl) {
        String url = rawUrl == null ? "" : rawUrl.trim();
        if (url.isEmpty()) {
            Toast.makeText(this, "Enter a Zoth Spatial Desk HTTPS URL", Toast.LENGTH_SHORT).show();
            return;
        }
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            url = "https://" + url;
        }
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_CUSTOM_URL, url).apply();
        statusLabel.setText("Opening in Meta Quest Browser (WebXR Passthrough & VR): " + url);

        Intent questIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
        questIntent.setPackage("com.oculus.browser");
        questIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            startActivity(questIntent);
            return;
        } catch (Exception ignored) {
            // Fallback to default browser handler
        }

        try {
            Intent fallback = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(fallback);
        } catch (Exception e) {
            statusLabel.setText("Could not open browser: " + e.getMessage());
            Toast.makeText(this, "Browser launch failed", Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.parseColor("#080B0A"));
        scroll.setFillViewport(true);

        LinearLayout outer = new LinearLayout(this);
        outer.setOrientation(LinearLayout.VERTICAL);
        outer.setGravity(Gravity.CENTER);
        outer.setPadding(dp(28), dp(28), dp(28), dp(28));

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setBackground(box(Color.parseColor("#111614"), Color.parseColor("#3B331A"), 18));
        card.setPadding(dp(26), dp(24), dp(26), dp(24));
        LinearLayout.LayoutParams cardLp = new LinearLayout.LayoutParams(
            dp(540), LinearLayout.LayoutParams.WRAP_CONTENT
        );
        card.setLayoutParams(cardLp);

        TextView badge = new TextView(this);
        badge.setText("ZOTHOS  //  QUEST 3 / 3S WEBXR WORKSTATION v" + BuildConfig.VERSION_NAME);
        badge.setTextColor(Color.parseColor("#D4AF37"));
        badge.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        badge.setTypeface(Typeface.MONOSPACE, Typeface.BOLD);
        card.addView(badge);

        TextView title = new TextView(this);
        title.setText("Zoth Spatial Desk");
        title.setTextColor(Color.parseColor("#F5F5F2"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 28);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams tLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        tLp.topMargin = dp(4);
        title.setLayoutParams(tLp);
        card.addView(title);

        TextView sub = new TextView(this);
        sub.setText("Launches directly into Meta Quest Browser for 60fps 1080p H.264 streaming, 25-joint hand tracking, 4-style touchable 3D keyboards & Passthrough MR.");
        sub.setTextColor(Color.parseColor("#9DA8A2"));
        sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        LinearLayout.LayoutParams sLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        sLp.topMargin = dp(6);
        sLp.bottomMargin = dp(10);
        sub.setLayoutParams(sLp);
        card.addView(sub);

        Button wifiBtn = makeBtn(
            "Launch on Local Wi-Fi  (" + URL_WIFI + ")",
            Color.parseColor("#D4AF37"),
            Color.parseColor("#080B0A"),
            Color.parseColor("#F4D06F")
        );
        wifiBtn.setOnClickListener(v -> openInQuestBrowser(URL_WIFI));
        card.addView(wifiBtn);

        Button tsBtn = makeBtn(
            "Launch on Tailscale  (" + URL_TAILSCALE + ")",
            Color.parseColor("#132822"),
            Color.parseColor("#34D399"),
            Color.parseColor("#255A49")
        );
        tsBtn.setOnClickListener(v -> openInQuestBrowser(URL_TAILSCALE));
        card.addView(tsBtn);

        Button usbBtn = makeBtn(
            "Launch over USB Cable  (" + URL_USB + ")",
            Color.parseColor("#11212B"),
            Color.parseColor("#38BDF8"),
            Color.parseColor("#244C63")
        );
        usbBtn.setOnClickListener(v -> openInQuestBrowser(URL_USB));
        card.addView(usbBtn);

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String savedUrl = prefs.getString(KEY_CUSTOM_URL, URL_WIFI);

        urlInput = new EditText(this);
        urlInput.setText(savedUrl);
        urlInput.setHint("https://<laptop-ip>:8448");
        urlInput.setSingleLine(true);
        urlInput.setTextColor(Color.parseColor("#F5F5F2"));
        urlInput.setHintTextColor(Color.parseColor("#6E7973"));
        urlInput.setBackground(box(Color.parseColor("#080B0A"), Color.parseColor("#2A332F"), 10));
        urlInput.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout.LayoutParams uLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        uLp.topMargin = dp(14);
        urlInput.setLayoutParams(uLp);
        card.addView(urlInput);

        Button customBtn = makeBtn(
            "Open Custom URL",
            Color.parseColor("#1D2220"),
            Color.parseColor("#F5F5F2"),
            Color.parseColor("#38423D")
        );
        customBtn.setOnClickListener(v -> openInQuestBrowser(urlInput.getText().toString()));
        card.addView(customBtn);

        statusLabel = new TextView(this);
        statusLabel.setText("Tip: On first launch, tap Advanced -> Proceed on the local TLS warning, then enter the 6-digit PIN from your laptop.");
        statusLabel.setTextColor(Color.parseColor("#8A9690"));
        statusLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        stLp.topMargin = dp(14);
        statusLabel.setLayoutParams(stLp);
        card.addView(statusLabel);

        outer.addView(card);
        scroll.addView(outer);
        setContentView(scroll);
    }
}
