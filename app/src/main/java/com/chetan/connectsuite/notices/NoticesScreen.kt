package com.chetan.connectsuite.notices

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import com.chetan.connectsuite.core.ui.components.ListRow
import com.chetan.connectsuite.core.ui.components.SidekickCard

/**
 * **Open-source licences** (PKT-013): every library in the release build, and on a tap the full text of each
 * licence it carries. Both come from `assets/licences/`, generated from the libraries' POMs; nothing is typed here.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NoticesScreen(onBack: () -> Unit) {
    val assets = LocalContext.current.assets
    // ~15 KB, read once; small enough for the first frame.
    val notices = remember { assets.open(Notice.LIST_ASSET).bufferedReader().use { parseNotices(it.readText()) } }
    var openKey by rememberSaveable { mutableStateOf<String?>(null) }
    val open = notices.firstOrNull { "${it.group}:${it.artifact}" == openKey }
    BackHandler(enabled = open != null) { openKey = null }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(open?.artifact ?: "Open-source licences") },
                navigationIcon = {
                    IconButton(onClick = { if (open != null) openKey = null else onBack() }) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "Back")
                    }
                },
            )
        },
    ) { padding ->
        if (open == null) {
            LazyColumn(
                Modifier.fillMaxSize().padding(padding),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                item {
                    Text(
                        "${notices.size} libraries in this app, each under the licences its own files name.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                items(notices, key = { "${it.group}:${it.artifact}" }) { notice ->
                    SidekickCard(padding = 4.dp, onClick = { openKey = "${notice.group}:${notice.artifact}" }) {
                        ListRow(
                            title = "${notice.artifact} ${notice.version}",
                            subtitle = "${notice.group} · " +
                                if (notice.readable) notice.licenceIds.joinToString(" and ") else "Licence not read",
                            showChevron = true,
                            modifier = Modifier.padding(horizontal = 12.dp),
                        )
                    }
                }
            }
        } else {
            Column(
                Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("${open.group}:${open.artifact}:${open.version}", style = MaterialTheme.typography.bodyMedium)
                if (!open.readable) {
                    Text("Licence not read: ${open.licenceNames}", style = MaterialTheme.typography.bodyMedium)
                } else {
                    for (id in open.licenceIds) {
                        Text(id, style = MaterialTheme.typography.titleMedium)
                        Notice.SOURCE_NOTES[id]?.let {
                            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        val text = remember(id) { assets.open(Notice.textAsset(id)).bufferedReader().use { it.readText() } }
                        Text(text, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                    }
                }
            }
        }
    }
}
